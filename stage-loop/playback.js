"use strict";

const { spawn } = require("node:child_process");
const { createInterface } = require("node:readline");
const { setTimeout: delay } = require("node:timers/promises");

function encodeArgs(movie, checkSeconds) {
  return [
    "-nostdin",
    "-loglevel",
    "error",
    "-nostats",
    "-progress",
    "pipe:2",
    ...(checkSeconds ? [] : ["-readrate", "1"]),
    "-stream_loop",
    "-1",
    "-hwaccel",
    "vaapi",
    "-hwaccel_device",
    "/dev/dri/renderD128",
    "-hwaccel_output_format",
    "vaapi",
    "-i",
    movie,
    "-map",
    "0:v:0",
    "-map",
    "0:a:0",
    "-vf",
    "scale_vaapi=w=1280:h=720:format=nv12",
    "-r",
    "30",
    "-c:v",
    "h264_vaapi",
    "-rc_mode",
    "VBR",
    "-b:v",
    "2500k",
    "-maxrate",
    "3500k",
    "-bufsize",
    "5000k",
    "-g",
    "30",
    "-bf",
    "0",
    "-c:a",
    "libopus",
    "-b:a",
    "128k",
    "-ac",
    "2",
    "-ar",
    "48000",
    ...(checkSeconds ? ["-t", String(checkSeconds)] : []),
    "-f",
    "nut",
    "pipe:1",
  ];
}

function encode(movie, signal, onFrame, checkSeconds) {
  const child = spawn("/usr/bin/ffmpeg", encodeArgs(movie, checkSeconds), {
    signal,
    killSignal: "SIGKILL",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const errors = [];
  const lines = createInterface({ input: child.stderr });
  lines.on("error", (error) => errors.push(error.message));
  lines.on("line", (line) => {
    if (line.startsWith("frame=")) onFrame(Number(line.slice(6)));
    else if (line.startsWith("[")) {
      errors.push(line);
      if (errors.length > 4) errors.shift();
    }
  });
  const closed = new Promise((resolve, reject) => {
    let spawnError;
    child.on("error", (error) => {
      spawnError = error;
    });
    child.stdout.on("error", (error) => {
      spawnError = error;
    });
    child.once("close", (code, exitSignal) => {
      if (spawnError) reject(spawnError);
      else if (code !== 0)
        reject(
          new Error(
            `FFmpeg exited (${code ?? exitSignal}). ${errors.join(" ")}`,
          ),
        );
      else resolve();
    });
  });
  return { output: child.stdout, closed };
}

async function checkMedia(movie) {
  let frames = 0;
  const encoder = encode(
    movie,
    AbortSignal.timeout(25000),
    (n) => {
      frames = n;
    },
    4,
  );
  encoder.output.resume();
  await encoder.closed;
  if (frames !== 120)
    throw new Error(
      `Expected 120 frames from the hardware encoder, got ${frames}.`,
    );
  return frames;
}

async function playMovie(api, streamer, movie, signal, interrupt) {
  signal.throwIfAborted();
  let frames = 0;
  let lastFrame = Date.now();
  let disconnectedAt = null;
  let connected = false;
  const encoder = encode(movie, signal, (n) => {
    if (n > frames) {
      lastFrame = Date.now();
      frames = n;
    }
  });
  const watchdog = setInterval(() => {
    const conn = streamer.voiceConnection?.streamConnection?.webRtcConn;
    const now = Date.now();
    if (connected && !conn?.ready) disconnectedAt ??= now;
    else disconnectedAt = null;
    if (!connected && conn?.ready && frames > 0) {
      connected = true;
      console.log("Discord Go Live connected. Video frames are advancing.");
    }
    if (disconnectedAt && now - disconnectedAt > 5000)
      interrupt(new Error("Discord media connection stopped responding."));
    else if (now - lastFrame > (frames ? 15000 : 35000))
      interrupt(new Error("FFmpeg stopped producing video frames."));
  }, 1000);
  let playback;
  try {
    playback = api.playStream(
      encoder.output,
      streamer,
      {
        type: "go-live",
        width: 1280,
        height: 720,
        frameRate: 30,
        streamPreview: false,
      },
      signal,
    );
    await Promise.race([playback, encoder.closed]);
    signal.throwIfAborted();
    throw new Error("The continuous video stream ended unexpectedly.");
  } finally {
    clearInterval(watchdog);
    if (signal.aborted && playback) {
      streamer.stopStream();
      const settled = await Promise.race([
        playback.then(
          () => true,
          () => true,
        ),
        delay(4000, false, { ref: false }),
      ]);
      if (!settled)
        throw Object.assign(new Error("Discord playback did not shut down."), {
          fatal: true,
        });
    }
  }
}

module.exports = { encodeArgs, checkMedia, playMovie };
