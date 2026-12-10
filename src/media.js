"use strict";

const { abortable } = require("./async");
const { spawn } = require("node:child_process");
const { PassThrough } = require("node:stream");

function filterPath(value) {
  return value
    .replaceAll("\\", "/")
    .replace(/[:'\[\],;]/g, (character) => `\\${character}`);
}

function makeEncoder(api, config, source) {
  const base =
    config.encoder === "vaapi"
      ? api.Encoders.vaapi({ device: config.vaapiDevice })
      : config.encoder === "nvenc"
        ? api.Encoders.nvenc({
            preset: config.nvencPreset,
            gpu: config.nvencGpu,
          })
        : api.Encoders.software({
            x264: { preset: config.softwarePreset, tune: "zerolatency" },
          });
  return (bitrate, maxBitrate) => {
    const settings = base(bitrate, maxBitrate);
    const h264 = { ...settings.H264 };
    if (!h264.name) throw new Error("H.264 encoder unavailable");
    // Labels are limited to validated Twitch names and a fixed YouTube label.
    h264.outFilters = [
      ...(config.watermark
        ? [
            `drawtext=fontfile='${filterPath(config.fontFile)}':text='${source.label}':expansion=none:fontsize=18:fontcolor=white@0.92:x=20:y=h-th-20:box=1:boxcolor=black@0.58:boxborderw=7`,
          ]
        : []),
      ...(h264.outFilters || []),
    ];
    h264.options = [
      ...(h264.options || []),
      ...(config.encoder === "vaapi" ? ["-rc_mode", "VBR"] : []),
      "-g",
      String(config.fps),
    ];
    return { ...settings, H264: h264 };
  };
}

function settledWithin(promise, ms) {
  let timer;
  return Promise.race([
    promise.then(
      () => true,
      () => true,
    ),
    new Promise((resolve) => {
      timer = setTimeout(() => resolve(false), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

class EncoderInput extends PassThrough {
  constructor(onError) {
    super();
    this.onError = onError;
  }

  pipe(destination, options) {
    // The encoder library creates a socket for Readable inputs. It may reset on a skip.
    destination.on("error", this.onError);
    return super.pipe(destination, options);
  }
}

function openYouTube(config, source, inputs, signal, onError) {
  const finite = source.kind === "video";
  const args = ["-nostdin", "-loglevel", "error", "-xerror"];
  for (const { url, headers } of inputs) {
    const httpHeaders = Object.entries(headers || {})
      .filter(
        ([name, value]) =>
          /^(user-agent|referer|origin|accept|accept-language)$/i.test(name) &&
          typeof value === "string" &&
          !/[\r\n\0]/.test(value),
      )
      .map(([name, value]) => `${name}: ${value}\r\n`)
      .join("");
    args.push(
      "-rw_timeout",
      "15000000",
      "-protocol_whitelist",
      "https,tls,tcp,crypto",
    );
    if (finite) {
      // Retry interrupted reads at their byte offset. A normal EOF ends the video.
      args.push(
        "-reconnect",
        "1",
        "-reconnect_on_network_error",
        "1",
        "-reconnect_on_http_error",
        "429,5xx",
        "-reconnect_delay_max",
        "4",
      );
    }
    if (httpHeaders) args.push("-headers", httpHeaders);
    args.push("-i", url);
  }
  args.push("-map", "0:v:0");
  if (config.includeAudio) args.push("-map", `${inputs.length - 1}:a:0`);
  if (inputs.length === 2) args.push("-shortest");
  args.push("-c", "copy", "-f", "nut", "pipe:1");
  const child = spawn(config.ffmpegPath, args, {
    signal,
    killSignal: "SIGKILL",
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-4096);
  });
  child.stderr.on("error", () => {});
  const stream = new EncoderInput(onError);
  const closed = new Promise((resolve) => {
    let failure;
    child.on("error", (error) => {
      failure = error;
    });
    child.stdout.on("error", (error) => {
      failure = error;
      if (finite) stream.end();
      else onError(error);
    });
    child.once("close", (code) => {
      const detail = stderr.trim().split(/\r?\n/).slice(0, 2).join(" ");
      resolve(
        failure ||
          (code !== 0
            ? new Error(
                `Could not read YouTube media (FFmpeg exited ${code ?? "on signal"}).${detail ? ` ${detail}` : ""}`,
              )
            : null),
      );
    });
  });
  child.stdout.pipe(stream);
  return { stream, closed };
}

class Media {
  constructor(api, streamer, config, log) {
    Object.assign(this, { api, streamer, config, log });
  }

  async play(source, resolved, signal, onProgress) {
    const { config, api, streamer, log } = this;
    const local = new AbortController();
    const combined = AbortSignal.any([signal, local.signal]);
    combined.throwIfAborted();
    const onError = (error) => {
      if (!combined.aborted) local.abort(error);
    };
    const input =
      source.platform === "youtube"
        ? openYouTube(config, source, resolved.inputs, combined, onError)
        : null;
    let prepared;
    try {
      prepared = api.prepareStream(
        input ? input.stream : resolved,
        {
          encoder: makeEncoder(api, config, source),
          height: config.height,
          frameRate: config.fps,
          bitrateVideo: config.videoBitrate,
          bitrateVideoMax: config.videoBitrateMax,
          bitrateAudio: config.audioBitrate,
          includeAudio: config.includeAudio,
          videoCodec: api.Utils.normalizeVideoCodec("H264"),
          hardwareAcceleratedDecoding: config.hardwareAcceleratedDecoding,
          minimizeLatency: false,
          customInputOptions: [
            "-thread_queue_size",
            "1024",
            "-rw_timeout",
            "30000000",
          ],
          customFfmpegFlags: ["-max_muxing_queue_size", "2048"],
        },
        combined,
      );
    } catch (error) {
      local.abort(error);
      input?.stream.destroy();
      await input?.closed;
      throw error;
    }
    const { command, output, promise: encoding } = prepared;
    if (input) output.on("pipe", (socket) => socket.on("error", onError));

    let lastProgress = Date.now();
    let lastFrame = -1;
    let slowSince = null;
    let started = false;
    let playback;
    let previousSample = null;
    command.on("error", onError);
    command.on("progress", ({ frames, timemark }) => {
      const now = Date.now();
      if (Number.isFinite(frames) && frames > lastFrame) {
        lastFrame = frames;
        lastProgress = now;
        if (!started && lastFrame > 0 && !combined.aborted) {
          started = true;
          onProgress();
        }
      }
      if (Number.isFinite(timemark)) {
        if (previousSample && now > previousSample.at) {
          const speed =
            ((timemark - previousSample.time) * 1000) /
            (now - previousSample.at);
          if (speed < config.watchdogMinimumSpeed) slowSince ??= now;
          else slowSince = null;
        }
        previousSample = { at: now, time: timemark };
      }
    });
    const watchdog = setInterval(
      () => {
        if (Date.now() - lastProgress > config.watchdogStallWindowMs)
          local.abort(new Error("Encoder stalled"));
        else if (
          slowSince &&
          Date.now() - slowSince > config.watchdogSlowWindowMs
        )
          local.abort(
            new Error("Encoder cannot keep up; lower height, fps or bitrate"),
          );
      },
      Math.min(5000, config.watchdogStallWindowMs),
    );
    const kill = () => {
      try {
        encoding.kill("SIGKILL");
      } catch {}
    };
    combined.addEventListener("abort", kill, { once: true });
    try {
      playback = Promise.resolve().then(() => {
        combined.throwIfAborted();
        return api.playStream(
          output,
          streamer,
          { type: "go-live", streamPreview: false },
          combined,
        );
      });
      let completion;
      if (input) {
        const drained = Promise.all([playback, encoding]);
        const reader = input.closed.then(async (error) => {
          // Finite videos can still have playable frames in the encoder and packetizer.
          if (error && source.kind === "video") await drained;
          if (error) throw error;
        });
        completion = Promise.all([drained, reader]);
      } else {
        const encoderFailure = encoding.then(() => new Promise(() => {}));
        completion = Promise.race([playback, encoderFailure]);
      }
      await abortable(completion, combined);
      if (combined.aborted) throw combined.reason;
    } catch (error) {
      if (!signal.aborted) throw combined.reason || error;
    } finally {
      clearInterval(watchdog);
      local.abort(new Error("Playback finished"));
      kill();
      input?.stream.destroy();
      output.destroy();
      try {
        streamer.stopStream();
      } catch (error) {
        log.warn(error);
      }
      combined.removeEventListener("abort", kill);
      // Never start a second stream while an old library call can still mutate the connection.
      const cleaned = await settledWithin(
        Promise.allSettled([encoding, playback, input?.closed]),
        config.shutdownTimeoutMs,
      );
      if (!cleaned)
        throw Object.assign(
          new Error(
            "Playback cleanup timed out; restarting the process is required",
          ),
          { fatal: true },
        );
    }
  }
}

module.exports = { Media, makeEncoder, settledWithin };
