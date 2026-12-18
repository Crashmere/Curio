package library

import (
	"bytes"
	"compress/gzip"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
)

type playbackSource struct {
	URL    string         `json:"url"`
	Mime   string         `json:"mime"`
	Codecs string         `json:"codecs,omitempty"`
	Audio  *playbackAudio `json:"audio,omitempty"`
}

type playbackAudio struct {
	Start    float64 `json:"start"`
	Duration float64 `json:"duration,omitempty"`
}

type playbackTimeline string

const (
	playbackShortSegments   playbackTimeline = "s2"
	playbackDefaultSegments playbackTimeline = "s4"
)

func requestPlaybackTimeline(r *http.Request) (playbackTimeline, error) {
	values, ok := r.URL.Query()["timeline"]
	if !ok {
		return "", nil
	}
	if len(values) != 1 {
		return "", errPlaybackTime
	}
	switch playbackTimeline(values[0]) {
	case playbackShortSegments:
		return playbackShortSegments, nil
	case playbackDefaultSegments:
		return playbackDefaultSegments, nil
	default:
		return "", errPlaybackTime
	}
}

func (timeline playbackTimeline) seconds() float64 {
	if timeline == playbackShortSegments {
		return playbackShortSegmentSeconds
	}
	return playbackSegmentSeconds
}

func (timeline playbackTimeline) cacheKey() string {
	if timeline == playbackShortSegments {
		return string(playbackShortSegments)
	}
	return string(playbackDefaultSegments)
}

func (timeline playbackTimeline) segment(duration float64, index int) (start, length float64) {
	if index < 0 {
		return 0, 0
	}
	start = float64(index) * timeline.seconds()
	return start, max(0, min(timeline.seconds(), duration-start))
}

func requestPlaybackVariant(r *http.Request) (string, error) {
	values, ok := r.URL.Query()["variant"]
	if !ok {
		return "", nil
	}
	if len(values) != 1 || values[0] == "" {
		return "", errPlaybackTime
	}
	return values[0], nil
}

type playbackVariant struct {
	ID            string
	Width         int
	Height        int
	MaxDim        int
	MaxVideoBps   int64
	PeakBandwidth int64
	AvgBandwidth  int64
	AudioKbps     int
	NVENCQuality  int
	CPUCRF        int
	Profile       string
	Codecs        string
}

type playbackDescriptor struct {
	Source        *playbackSource `json:"source,omitempty"`
	Stream        playbackSource  `json:"stream"`
	Duration      float64         `json:"duration,omitempty"`
	FrameRate     float64         `json:"frameRate,omitempty"`
	FallbackError string          `json:"fallbackError,omitempty"`
}

type playbackSpec struct {
	hash, stamp, path          string
	duration, start, frameRate float64
	frameStart, timeBase       float64
	width, height              int
	nativeRotation             float64
	hdr                        bool
	hdrPeak                    float64
	transfer                   string
	colorPrimaries, colorSpace string
	sourceCodecs               string
	sourceMime                 string
	sourceBitrate              int64
	hasAlpha                   bool
	videoCodec                 string
	sourceAudio                *playbackAudio
	originalSize               int64
	originalModified           int64
	nativeRemux                bool
	nativeMDATs                int
	nativeMovieTimescale       uint32
	nativeVideoTimescale       uint32
	nativeVideoTag             string
}

func (spec *playbackSpec) orientedDimensions() (int, int) {
	w, h := spec.width, spec.height
	if int(math.Round(math.Abs(spec.nativeRotation)))%180 != 0 {
		w, h = h, w
	}
	return max(2, w), max(2, h)
}

func fitEvenDimensions(ow, oh, maxDim int) (int, int) {
	longEdge := max(ow, oh)
	if longEdge <= maxDim {
		return max(2, (ow/2)*2), max(2, (oh/2)*2)
	}
	scale := float64(maxDim) / float64(longEdge)
	w := max(2, int(math.Round(float64(ow)*scale/2))*2)
	h := max(2, int(math.Round(float64(oh)*scale/2))*2)
	return w, h
}

func h264VariantCodecs(profile string, w, h int, fps float64, hasAudio bool) string {
	prefix := "6400"
	if profile == "main" {
		prefix = "4d40"
	}
	level := "1f"
	pixels := w * h
	switch {
	case pixels > 1280*720:
		if fps > 35 {
			level = "2a"
		} else {
			level = "28"
		}
	case pixels > 854*480:
		if fps > 35 {
			level = "20"
		} else {
			level = "1f"
		}
	default:
		level = "1e"
	}
	if hasAudio {
		return fmt.Sprintf("avc1.%s%s,mp4a.40.2", prefix, level)
	}
	return fmt.Sprintf("avc1.%s%s", prefix, level)
}

func (spec *playbackSpec) sourceVideoBitrateCap() int64 {
	total := spec.sourceBitrate
	if total <= 0 && spec.duration > 0 && spec.originalSize > 0 {
		total = int64(float64(spec.originalSize*8) / spec.duration)
	}
	if total <= 0 {
		return 4_500_000
	}
	video := total
	if spec.sourceAudio != nil && video > 160_000 {
		video -= 128_000
	}
	mult := 1.5
	switch spec.videoCodec {
	case "h264":
		mult = 1.15
	case "mpeg4", "vp8":
		mult = 1.0
	}
	return max(600_000, int64(float64(video)*mult))
}

func (spec *playbackSpec) buildVariant(id string, maxDim int, baseMaxBps int64, audioKbps, nvencCQ, cpuCRF int, profile string) playbackVariant {
	ow, oh := spec.orientedDimensions()
	w, h := fitEvenDimensions(ow, oh, maxDim)
	maxVideo := max(400_000, min(baseMaxBps, spec.sourceVideoBitrateCap()))
	hasAudio := spec.sourceAudio != nil
	if !hasAudio {
		audioKbps = 0
	}
	audioBps := int64(audioKbps) * 1000
	avgVideo := maxVideo * 85 / 100
	return playbackVariant{
		ID:            id,
		Width:         w,
		Height:        h,
		MaxDim:        maxDim,
		MaxVideoBps:   maxVideo,
		PeakBandwidth: (maxVideo + audioBps) * 112 / 100,
		AvgBandwidth:  (avgVideo + audioBps) * 110 / 100,
		AudioKbps:     audioKbps,
		NVENCQuality:  nvencCQ,
		CPUCRF:        cpuCRF,
		Profile:       profile,
		Codecs:        h264VariantCodecs(profile, w, h, spec.frameRate, hasAudio),
	}
}

// playbackVariants returns the adaptive ladder ordered for fast startup:
// a balanced 720p tier comes first when available so Safari and cold-start
// players begin quickly on slow links while immediately stepping up on LAN.
func (spec *playbackSpec) playbackVariants() []playbackVariant {
	ow, oh := spec.orientedDimensions()
	longEdge := max(ow, oh)
	if longEdge <= 854 {
		native := spec.buildVariant("med", 854, 2_200_000, 128, 24, 24, "high")
		if native.MaxVideoBps >= 1_500_000 {
			low := spec.buildVariant("low", 640, min(1_000_000, native.MaxVideoBps*65/100), 96, 28, 27, "main")
			return []playbackVariant{native, low}
		}
		return []playbackVariant{native}
	}
	if longEdge <= 1280 {
		med := spec.buildVariant("med", 1280, 2_200_000, 128, 25, 24, "high")
		if med.MaxVideoBps >= 1_100_000 {
			low := spec.buildVariant("low", 854, min(1_100_000, med.MaxVideoBps*65/100), 96, 28, 27, "main")
			return []playbackVariant{med, low}
		}
		return []playbackVariant{med}
	}
	high := spec.buildVariant("high", 1920, 4_500_000, 128, 23, 23, "high")
	med := spec.buildVariant("med", 1280, 2_200_000, 128, 25, 24, "high")
	if high.MaxVideoBps >= med.MaxVideoBps+500_000 {
		low := spec.buildVariant("low", 854, 1_100_000, 96, 28, 27, "main")
		return []playbackVariant{med, high, low}
	}
	low := spec.buildVariant("low", 854, min(1_100_000, high.MaxVideoBps*65/100), 96, 28, 27, "main")
	return []playbackVariant{high, low}
}

func (spec *playbackSpec) playbackVariant(name string) (playbackVariant, error) {
	variants := spec.playbackVariants()
	if name == "" {
		for _, v := range variants {
			if v.ID == "high" {
				return v, nil
			}
		}
		return variants[0], nil
	}
	for _, v := range variants {
		if v.ID == name {
			return v, nil
		}
	}
	return playbackVariant{}, errPlaybackTime
}

var errPlaybackDeleted = errors.New("视频已被永久删除")
var errPlaybackIntegrity = errors.New("原件大小或类型异常，请检查存储")
var errPlaybackAlpha = errors.New("此透明视频无法生成保留透明通道的兼容播放，请下载原件查看")

func (l *Library) playbackAllowed(hash string) error {
	var kind string
	var pending bool
	err := l.readDB().QueryRow("SELECT kind,purge_pending FROM assets WHERE id=?", hash).Scan(&kind, &pending)
	if err != nil {
		return err
	}
	if pending {
		return errPlaybackDeleted
	}
	if kind != "video" {
		return sql.ErrNoRows
	}
	return nil
}

func videoHasAlpha(pixels, alphaMode string) bool {
	return alphaMode == "1" || strings.Contains(pixels, "yuva") || strings.Contains(pixels, "rgba") || strings.Contains(pixels, "bgra") || strings.Contains(pixels, "argb") || strings.Contains(pixels, "abgr") || strings.Contains(pixels, "gbrap")
}

func (l *Library) playbackOriginal(hash string) (Asset, os.FileInfo, error) {
	if err := l.playbackAllowed(hash); err != nil {
		return Asset{}, nil, err
	}
	f, err := l.asset(hash)
	if err != nil {
		return Asset{}, nil, err
	}
	stat, err := os.Lstat(l.storedObject(f))
	if err != nil {
		return Asset{}, nil, err
	}
	if !stat.Mode().IsRegular() || stat.Size() != f.Size {
		return Asset{}, nil, fmt.Errorf("%w: original size or type changed", errPlaybackIntegrity)
	}
	return f, stat, nil
}

func (p *playbackCache) specification(ctx context.Context, l *Library, f Asset, stat os.FileInfo) (*playbackSpec, error) {
	key := playbackStamp(f.ID, stat)
	p.mu.Lock()
	if cached, ok := p.specs[key]; ok {
		cached.used = time.Now()
		p.specs[key] = cached
		p.mu.Unlock()
		return cached.spec, nil
	}
	if job := p.jobs[key]; job != nil {
		if job.waiters == 0 {
			p.mu.Unlock()
			select {
			case <-ctx.Done():
				return nil, ctx.Err()
			case <-job.done:
				return p.specification(ctx, l, f, stat)
			}
		}
		job.waiters++
		p.mu.Unlock()
		if err := p.await(ctx, job); err != nil {
			return nil, err
		}
		return job.spec, nil
	}
	jobCtx, job, err := p.newJobLocked(key, f.ID, 2<<20, 20*time.Second)
	p.mu.Unlock()
	if err != nil {
		return nil, err
	}
	go func() {
		spec, err := l.probePlayback(jobCtx, f.ID, key)
		p.finishJob(jobCtx, key, job, nil, spec, err)
	}()
	if err = p.await(ctx, job); err != nil {
		return nil, err
	}
	return job.spec, nil
}

func (l *Library) probePlayback(ctx context.Context, hash, stamp string) (*playbackSpec, error) {
	original, originalStat, err := l.playbackOriginal(hash)
	if err != nil {
		return nil, err
	}
	return l.probePlaybackSource(ctx, hash, stamp, original, originalStat)
}

func (l *Library) probePlaybackSource(ctx context.Context, hash, stamp string, original Asset, originalStat os.FileInfo) (*playbackSpec, error) {
	release, err := l.acquirePlaybackCPU(ctx)
	if err != nil {
		return nil, err
	}
	defer release()
	output := &boundedBuffer{maximum: 256 << 10}
	err = commandOutput(ctx, "ffprobe", output, "-v", "error", "-protocol_whitelist", "file,pipe", "-show_entries", "format=format_name,duration,start_time,bit_rate:stream=codec_type,codec_name,codec_tag_string,profile,width,height,pix_fmt,duration,start_time,time_base,avg_frame_rate,color_transfer,color_primaries,color_space,bit_rate:stream_tags=alpha_mode:stream_side_data=rotation", "-of", "json", l.storedObject(original))
	if err != nil {
		return nil, err
	}
	var raw struct {
		Streams []struct {
			Type      string            `json:"codec_type"`
			Codec     string            `json:"codec_name"`
			Tag       string            `json:"codec_tag_string"`
			Profile   string            `json:"profile"`
			Pixels    string            `json:"pix_fmt"`
			Width     int               `json:"width"`
			Height    int               `json:"height"`
			Duration  string            `json:"duration"`
			Start     string            `json:"start_time"`
			Rate      string            `json:"avg_frame_rate"`
			TimeBase  string            `json:"time_base"`
			Transfer  string            `json:"color_transfer"`
			Primaries string            `json:"color_primaries"`
			Space     string            `json:"color_space"`
			BitRate   string            `json:"bit_rate"`
			Tags      map[string]string `json:"tags"`
			SideData  []struct {
				Rotation *float64 `json:"rotation"`
			} `json:"side_data_list"`
		} `json:"streams"`
		Format struct {
			Name     string `json:"format_name"`
			Duration string `json:"duration"`
			Start    string `json:"start_time"`
			BitRate  string `json:"bit_rate"`
		} `json:"format"`
	}
	if err = json.Unmarshal(output.Bytes(), &raw); err != nil {
		return nil, err
	}
	spec := &playbackSpec{hash: hash, stamp: stamp, path: l.storedObject(original), originalSize: originalStat.Size(), originalModified: originalStat.ModTime().UnixNano()}
	spec.frameStart, _ = strconv.ParseFloat(raw.Format.Start, 64)
	if bps, parseErr := strconv.ParseInt(raw.Format.BitRate, 10, 64); parseErr == nil && bps > 0 {
		spec.sourceBitrate = bps
	}
	video, audio, audioCompatible, audioAACLC := false, false, true, false
	videoCodec, audioCodec, audioHint := "", "", ""
	for _, stream := range raw.Streams {
		if stream.Type == "audio" && !audio {
			audio = true
			audioCodec = stream.Codec
			audioAACLC = stream.Codec == "aac" && stream.Profile == "LC"
			switch stream.Codec {
			case "aac":
				switch stream.Profile {
				case "LC", "":
					audioCompatible, audioHint = true, "mp4a.40.2"
				case "HE-AAC":
					audioCompatible, audioHint = true, "mp4a.40.5"
				case "HE-AACv2":
					audioCompatible, audioHint = true, "mp4a.40.29"
				default:
					audioCompatible = false
				}
			case "pcm_s16le":
				// PCM16 QuickTime recordings can play without converting the video.
				audioCompatible = true
			case "opus":
				audioCompatible, audioHint = true, "opus"
			case "mp3":
				audioCompatible, audioHint = true, "mp4a.40.34"
			default:
				audioCompatible = false
			}
			start, _ := strconv.ParseFloat(stream.Start, 64)
			if math.IsNaN(start) || math.IsInf(start, 0) {
				start = 0
			}
			spec.sourceAudio = &playbackAudio{Start: start, Duration: playbackNumber(stream.Duration)}
		}
		if stream.Type != "video" || video {
			continue
		}
		video = true
		videoCodec = stream.Codec
		spec.videoCodec = stream.Codec
		if spec.sourceBitrate <= 0 {
			if bps, parseErr := strconv.ParseInt(stream.BitRate, 10, 64); parseErr == nil && bps > 0 {
				spec.sourceBitrate = bps
			}
		}
		if n, d, ok := strings.Cut(stream.TimeBase, "/"); ok && playbackNumber(d) > 0 {
			spec.timeBase = playbackNumber(n) / playbackNumber(d)
		}
		spec.hasAlpha = videoHasAlpha(stream.Pixels, stream.Tags["alpha_mode"])
		spec.width, spec.height = stream.Width, stream.Height
		spec.duration = playbackNumber(stream.Duration)
		spec.start, _ = strconv.ParseFloat(stream.Start, 64)
		if stream.Start == "" || stream.Start == "N/A" {
			spec.start, _ = strconv.ParseFloat(raw.Format.Start, 64)
		}
		parts := strings.Split(stream.Rate, "/")
		if len(parts) == 2 {
			denominator := playbackNumber(parts[1])
			if denominator > 0 {
				spec.frameRate = playbackNumber(parts[0]) / denominator
			}
		}
		spec.transfer = stream.Transfer
		spec.colorPrimaries, spec.colorSpace = stream.Primaries, stream.Space
		spec.hdr = stream.Transfer == "smpte2084" || stream.Transfer == "arib-std-b67"
		for _, data := range stream.SideData {
			if data.Rotation != nil {
				spec.nativeRotation = *data.Rotation
			}
		}
		if stream.Codec == "h264" && (stream.Tag == "avc1" || stream.Tag == "avc3") && (stream.Profile == "Constrained Baseline" || stream.Profile == "Baseline" || stream.Profile == "Main" || stream.Profile == "High") && (stream.Pixels == "yuv420p" || stream.Pixels == "yuvj420p") {
			spec.sourceCodecs = stream.Tag
		}
		if stream.Codec == "hevc" && (stream.Tag == "hvc1" || stream.Tag == "hev1") && (stream.Profile == "Main" || stream.Profile == "Main 10") {
			spec.sourceCodecs = stream.Tag
		}
		if stream.Codec == "av1" && (stream.Tag == "av01" || stream.Tag == "") && (stream.Profile == "Main" || stream.Pixels == "yuv420p" || stream.Pixels == "yuv420p10le") {
			spec.sourceCodecs = "av01"
		}
	}
	if spec.duration <= 0 {
		spec.duration = playbackNumber(raw.Format.Duration)
	} else {
		// Covers and browser movie clocks are relative to the container origin.
		spec.duration += spec.start - spec.frameStart
	}
	if spec.sourceAudio != nil {
		spec.sourceAudio.Start -= spec.frameStart
	}
	if !video || spec.width <= 0 || spec.height <= 0 || spec.duration <= 0 || math.IsNaN(spec.start) || math.IsInf(spec.start, 0) || math.IsNaN(spec.frameStart) || math.IsInf(spec.frameStart, 0) {
		return nil, errPlaybackTime
	}
	if spec.sourceBitrate <= 0 && spec.originalSize > 0 {
		spec.sourceBitrate = int64(float64(spec.originalSize*8) / spec.duration)
	}
	iso, webm := false, false
	for _, name := range strings.Split(raw.Format.Name, ",") {
		iso = iso || name == "mov" || name == "mp4"
		webm = webm || name == "webm"
	}
	declaredWebM := original.Format == "webm" || strings.TrimSpace(strings.ToLower(strings.SplitN(original.MIME, ";", 2)[0])) == "video/webm"
	if iso && audioCompatible && spec.sourceCodecs != "" {
		spec.sourceMime = "video/mp4"
		if audioHint != "" {
			spec.sourceCodecs += ", " + audioHint
		}
	} else {
		spec.sourceCodecs = ""
	}
	if webm && declaredWebM && (!audio || audioCodec == "opus" || audioCodec == "vorbis") {
		switch videoCodec {
		case "vp8", "vp9":
			spec.sourceCodecs = videoCodec
		case "av1":
			spec.sourceCodecs = "av01"
		}
		if spec.sourceCodecs != "" {
			spec.sourceMime = "video/webm"
			if audio {
				spec.sourceCodecs += ", " + audioCodec
			}
		}
	}
	// Small track lead is ordinary encoder delay. Standard WebM/Opus files also
	// carry a tiny negative container origin (typically -3 ms pre-skip) while video
	// starts near zero; larger container offsets still require compatibility mode.
	videoLead := spec.start - spec.frameStart
	frameOriginOK := math.Abs(spec.frameStart) <= 0.001 ||
		(spec.sourceMime == "video/webm" && spec.frameStart >= -0.05 && spec.frameStart <= 0.001 && spec.start >= -0.001 && spec.start <= 0.25)
	if !frameOriginOK || videoLead < -0.001 || videoLead > 0.25 {
		spec.sourceCodecs = ""
	}
	spec.admitNativeRemux(original, originalStat, audio, audioAACLC)
	if spec.hdr {
		spec.hdrPeak = l.probePlaybackHDRPeak(ctx, spec.path, spec.transfer)
	}
	if err = l.playbackAllowed(hash); err != nil {
		return nil, err
	}
	return spec, nil
}

func playbackNumber(text string) float64 {
	v, err := strconv.ParseFloat(text, 64)
	if err != nil || v <= 0 || math.IsNaN(v) || math.IsInf(v, 0) {
		return 0
	}
	return v
}

func (l *Library) playbackRequest(r *http.Request) (*playbackCache, *playbackSpec, error) {
	hash := chi.URLParam(r, "id")
	if !validHash.MatchString(hash) {
		return nil, nil, sql.ErrNoRows
	}
	f, stat, err := l.playbackOriginal(hash)
	if err != nil {
		return nil, nil, err
	}
	p, err := l.playbackManager()
	if err != nil {
		return nil, nil, err
	}
	spec, err := p.specification(r.Context(), l, f, stat)
	return p, spec, err
}

func playbackFailure(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, sql.ErrNoRows), errors.Is(err, errPlaybackDeleted):
		fail(w, 404, "视频或资源不存在")
	case errors.Is(err, errPlaybackIntegrity):
		writeJSON(w, 409, map[string]string{"error": err.Error(), "code": "original_integrity_error"})
	case os.IsNotExist(err):
		writeJSON(w, 503, map[string]string{"error": "原件暂不可读，请检查存储", "code": "original_missing"})
	case errors.Is(err, errPlaybackAlpha):
		writeJSON(w, 415, map[string]string{"error": err.Error(), "code": "alpha_playback_unsupported"})
	case errors.Is(err, errPlaybackTime):
		fail(w, 400, err)
	default:
		writeJSON(w, 503, map[string]string{"error": "视频播放暂不可用，请稍后重试", "code": "playback_unavailable"})
	}
}

func (l *Library) playbackInfo(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	_, spec, err := l.playbackRequest(r)
	if err != nil {
		playbackFailure(w, err)
		return
	}
	result := playbackDescriptor{
		Stream: playbackSource{
			URL:  fmt.Sprintf("/curio/media/%s/stream/master.m3u8?recipe=%s", spec.hash, playbackRecipe),
			Mime: "application/vnd.apple.mpegurl",
		},
		Duration:  spec.duration,
		FrameRate: spec.frameRate,
	}
	if spec.hasAlpha {
		result.FallbackError = errPlaybackAlpha.Error()
	}
	if spec.nativeRemux {
		record, nativeErr := l.enqueueNativeRemux(spec)
		if nativeErr != nil && l.playbackAllowed(spec.hash) == nil {
			slog.Warn("prepare native MP4 playback", "asset", spec.hash, "error", nativeErr)
		}
		if record != nil {
			result.Source = &playbackSource{URL: "/curio/media/" + spec.hash + "/native?revision=" + record.Digest, Mime: spec.sourceMime, Codecs: spec.sourceCodecs, Audio: spec.sourceAudio}
		}
	} else if spec.sourceCodecs != "" {
		url := "/curio/media/" + spec.hash + "/source"
		if digest := filepath.Base(spec.path); digest != spec.hash {
			url += "?revision=" + digest
		}
		result.Source = &playbackSource{URL: url, Mime: spec.sourceMime, Codecs: spec.sourceCodecs, Audio: spec.sourceAudio}
	}
	if err = l.playbackAllowed(spec.hash); err != nil {
		playbackFailure(w, err)
		return
	}
	writeJSON(w, 200, result)
}

func servePlaylist(w http.ResponseWriter, r *http.Request, content string) {
	w.Header().Set("Content-Type", "application/vnd.apple.mpegurl")
	w.Header().Set("Cache-Control", "private, max-age=60")
	w.Header().Add("Vary", "Accept-Encoding")
	if acceptsGzip(r.Header.Get("Accept-Encoding")) && len(content) >= 512 {
		var compressed bytes.Buffer
		gz, err := gzip.NewWriterLevel(&compressed, gzip.BestSpeed)
		if err == nil {
			_, writeErr := gz.Write([]byte(content))
			closeErr := gz.Close()
			if writeErr == nil && closeErr == nil {
				w.Header().Set("Content-Encoding", "gzip")
				w.Header().Set("Content-Length", strconv.Itoa(compressed.Len()))
				w.WriteHeader(http.StatusOK)
				if r.Method != http.MethodHead {
					_, _ = w.Write(compressed.Bytes())
				}
				return
			}
		}
	}
	w.Header().Set("Content-Length", strconv.Itoa(len(content)))
	w.WriteHeader(http.StatusOK)
	if r.Method != http.MethodHead {
		_, _ = w.Write([]byte(content))
	}
}

func (l *Library) streamMasterPlaylist(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	_, spec, err := l.playbackRequest(r)
	if err == nil && spec.hasAlpha {
		err = errPlaybackAlpha
	}
	if err != nil {
		playbackFailure(w, err)
		return
	}
	var playlist strings.Builder
	playlist.WriteString("#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-INDEPENDENT-SEGMENTS\n")
	for _, variant := range spec.playbackVariants() {
		fmt.Fprintf(&playlist, "#EXT-X-STREAM-INF:BANDWIDTH=%d,AVERAGE-BANDWIDTH=%d,RESOLUTION=%dx%d,CODECS=\"%s\"",
			variant.PeakBandwidth, variant.AvgBandwidth, variant.Width, variant.Height, variant.Codecs)
		if spec.frameRate > 0 && !math.IsInf(spec.frameRate, 0) && !math.IsNaN(spec.frameRate) {
			fmt.Fprintf(&playlist, ",FRAME-RATE=%.3f", spec.frameRate)
		}
		fmt.Fprintf(&playlist, "\nindex.m3u8?timeline=%s&variant=%s&recipe=%s\n", playbackDefaultSegments, variant.ID, playbackRecipe)
	}
	if err = l.playbackAllowed(spec.hash); err != nil {
		playbackFailure(w, err)
		return
	}
	servePlaylist(w, r, playlist.String())
}

func (l *Library) streamPlaylist(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	_, spec, err := l.playbackRequest(r)
	timeline, timelineErr := requestPlaybackTimeline(r)
	variantName, variantErr := requestPlaybackVariant(r)
	if err == nil {
		err = timelineErr
	}
	if err == nil {
		err = variantErr
	}
	if err == nil && spec.hasAlpha {
		err = errPlaybackAlpha
	}
	var variant playbackVariant
	if err == nil {
		variant, err = spec.playbackVariant(variantName)
	}
	if err != nil {
		playbackFailure(w, err)
		return
	}
	var playlist strings.Builder
	fmt.Fprintf(&playlist, "#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:%.0f\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-INDEPENDENT-SEGMENTS\n", timeline.seconds())
	for index := 0; ; index++ {
		_, duration := timeline.segment(spec.duration, index)
		if duration <= 0 {
			break
		}
		fmt.Fprintf(&playlist, "#EXTINF:%.6f,\n%d.ts?recipe=%s", duration, index, playbackRecipe)
		if timeline != "" {
			fmt.Fprintf(&playlist, "&timeline=%s", timeline)
		}
		if variantName != "" {
			fmt.Fprintf(&playlist, "&variant=%s", variant.ID)
		}
		playlist.WriteByte('\n')
	}
	playlist.WriteString("#EXT-X-ENDLIST\n")
	if err = l.playbackAllowed(spec.hash); err != nil {
		playbackFailure(w, err)
		return
	}
	servePlaylist(w, r, playlist.String())
}

func (l *Library) streamSegment(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	p, spec, err := l.playbackRequest(r)
	timeline, timelineErr := requestPlaybackTimeline(r)
	variantName, variantErr := requestPlaybackVariant(r)
	if err == nil && spec.hasAlpha {
		err = errPlaybackAlpha
	}
	var variant playbackVariant
	if err == nil {
		if variantErr != nil {
			err = variantErr
		} else {
			variant, err = spec.playbackVariant(variantName)
		}
	}
	index, parseErr := strconv.Atoi(chi.URLParam(r, "segment"))
	if err == nil {
		_, duration := timeline.segment(spec.duration, index)
		if timelineErr != nil || parseErr != nil || duration <= 0 {
			err = errPlaybackTime
		}
	}
	if err != nil {
		playbackFailure(w, err)
		return
	}
	var entry *playbackEntry
	if r.Method == http.MethodHead {
		p.mu.Lock()
		p.expireLocked(time.Now())
		entry = p.entries[playbackSegmentKey(spec, index, timeline, variant.ID)]
		if entry != nil {
			entry.refs++
			entry.used = time.Now()
		}
		p.mu.Unlock()
	} else {
		entry, err = p.segment(r.Context(), l, spec, index, timeline, variant)
	}
	if err != nil {
		playbackFailure(w, err)
		return
	}
	if entry != nil {
		defer p.release(entry)
	}
	if err = l.playbackAllowed(spec.hash); err != nil {
		playbackFailure(w, err)
		return
	}
	w.Header().Set("Content-Type", "video/mp2t")
	if entry == nil {
		w.WriteHeader(http.StatusOK)
		return
	}
	if r.Method != http.MethodHead {
		p.prefetchSegment(l, spec, index+1, timeline, variant)
	}
	w.Header().Set("Cache-Control", "private, max-age=60")
	w.Header().Set("ETag", entry.etag)
	w.Header().Set("X-Curio-Playback-Engine", entry.engine)
	w.Header().Set("X-Curio-Playback-Variant", variant.ID)
	http.ServeContent(w, r, fmt.Sprintf("%d.ts", index), time.Time{}, bytes.NewReader(entry.data))
}
