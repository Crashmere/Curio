package library

import (
	"context"
	"fmt"
	"mime"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"

	"github.com/go-chi/chi/v5"
)

const (
	losslessPNGMaxSourceBytes = 64 << 20
	losslessPNGMaxOutputBytes = 128 << 20
	losslessPNGMaxPixels      = 25_000_000
)

var (
	losslessPNGPresetRe = regexp.MustCompile(`^[01][0-9a-fA-F]{2}(?:[0-9a-fA-F]{2})?$`)
	safeFormatRe        = regexp.MustCompile(`^[a-z0-9]+$`)
)

func parseVipsHeaderMeta(raw string) (width, height int, preset string) {
	for _, line := range strings.Split(raw, "\n") {
		key, value, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		key = strings.TrimSpace(key)
		value = strings.TrimSpace(value)
		switch key {
		case "width":
			width, _ = strconv.Atoi(value)
		case "height":
			height, _ = strconv.Atoi(value)
		case "exif-ifd0-Make":
			fields := strings.Fields(value)
			if len(fields) > 0 && losslessPNGPresetRe.MatchString(fields[0]) {
				preset = fields[0]
			}
		}
	}
	return width, height, preset
}

func (l *Library) losslessPNG(w http.ResponseWriter, r *http.Request) {
	hash := chi.URLParam(r, "id")
	if !validHash.MatchString(hash) {
		http.NotFound(w, r)
		return
	}
	a, err := l.mediaAsset(hash)
	if err != nil || a.purgePending {
		http.NotFound(w, r)
		return
	}
	format := strings.ToLower(strings.TrimSpace(a.Format))
	if a.Kind != "image" || format == "svg" || !safeFormatRe.MatchString(format) {
		fail(w, 400, "仅支持静态位图无损转换")
		return
	}
	sourcePath := l.storedObject(a)
	sourceStat, err := os.Stat(sourcePath)
	if err != nil || !sourceStat.Mode().IsRegular() {
		http.NotFound(w, r)
		return
	}
	if sourceStat.Size() > losslessPNGMaxSourceBytes {
		fail(w, 413, "原图超过无损转换的 64 MiB 限制")
		return
	}

	etag := fmt.Sprintf(`"lossless-png-%s"`, a.ContentHash)
	w.Header().Set("ETag", etag)
	w.Header().Set("Cache-Control", "private,max-age=86400")
	if match := strings.TrimSpace(r.Header.Get("If-None-Match")); match != "" {
		for _, candidate := range strings.Split(match, ",") {
			tag := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(candidate), "W/"))
			if tag == etag || tag == "*" {
				w.WriteHeader(http.StatusNotModified)
				return
			}
		}
	}

	workRoot := filepath.Join(l.Root, "work")
	if err = os.MkdirAll(workRoot, 0700); err != nil {
		fail(w, 500, "无法准备临时转换目录")
		return
	}
	work, err := os.MkdirTemp(workRoot, hash+"-lossless-")
	if err != nil {
		fail(w, 500, "无法创建临时转换目录")
		return
	}
	defer os.RemoveAll(work)

	input := filepath.Join(work, "source."+format)
	if err = os.Link(sourcePath, input); err != nil {
		if err = os.Symlink(sourcePath, input); err != nil {
			fail(w, 500, "无法读取原图文件")
			return
		}
	}

	ctx := context.WithValue(r.Context(), foregroundMediaKey{}, true)
	if rawHeader, errHeader := l.cpuCommand(ctx, "vipsheader", "-a", input); errHeader == nil {
		width, height, preset := parseVipsHeaderMeta(string(rawHeader))
		if width > 0 && height > 0 && int64(width)*int64(height) > losslessPNGMaxPixels {
			fail(w, 413, "原图超过无损转换的 2500 万像素限制")
			return
		}
		if preset != "" {
			w.Header().Set("X-Curio-Tank-Preset", preset)
		}
	}
	if ctx.Err() != nil {
		return
	}

	output := filepath.Join(work, "output.png")
	if _, err = l.cpuCommand(ctx, "vips", "autorot", input, output+"[strip,compression=2]"); err != nil {
		if ctx.Err() != nil {
			return
		}
		if _, ffErr := l.cpuCommand(ctx, "ffmpeg", "-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe", "-threads", "2", "-filter_threads", "1", "-i", input, "-frames:v", "1", "-compression_level", "2", "-threads", "2", "-y", output); ffErr != nil {
			if ctx.Err() != nil {
				return
			}
			fail(w, 422, "无法将该图片无损转换为 PNG")
			return
		}
	}

	file, err := os.Open(output)
	if err != nil {
		fail(w, 500, "无损 PNG 输出读取失败")
		return
	}
	defer file.Close()
	outStat, err := file.Stat()
	if err != nil || !outStat.Mode().IsRegular() {
		fail(w, 500, "无损 PNG 输出无效")
		return
	}
	if outStat.Size() > losslessPNGMaxOutputBytes {
		fail(w, 413, "无损 PNG 输出超过 128 MiB 限制")
		return
	}

	stem := strings.TrimSuffix(a.Name, filepath.Ext(a.Name))
	if stem == "" {
		stem = a.ID
	}
	name := stem + ".png"
	disposition := "inline"
	if r.URL.Query().Get("download") == "1" {
		disposition = "attachment"
	}
	w.Header().Set("Content-Type", "image/png")
	w.Header().Set("Content-Disposition", mime.FormatMediaType(disposition, map[string]string{"filename": name}))
	http.ServeContent(w, r, name, sourceStat.ModTime(), file)
}
