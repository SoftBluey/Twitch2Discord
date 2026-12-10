"use strict";

const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { readFileSync } = require("node:fs");
const { isAbsolute, join } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { checkMedia, playMovie } = require("./playback");

const CONFIG_DIR = "/etc/discord-stage-loop";
const configPath = join(CONFIG_DIR, "config.json");

function validateConfig(config) {
  if (Object.hasOwn(config || {}, "stageUrl")) {
    const stageUrl =
      typeof config.stageUrl === "string" ? config.stageUrl.trim() : "";
    const match =
      /^https:\/\/(?:(?:canary|ptb|www)\.)?discord\.com\/channels\/(\d{17,20})\/(\d{17,20})\/?(?:[?#][^\s]*)?$/i.exec(
        stageUrl,
      );
    if (!match)
      throw new Error(
        "stageUrl must be a Discord Stage channel link from Copy Link.",
      );
    const [, guildId, channelId] = match;
    config = { ...config, guildId, channelId };
  }
  for (const key of ["guildId", "channelId"]) {
    if (
      !/^[0-9]{17,20}$/.test(config?.[key]) ||
      typeof config[key] !== "string"
    )
      throw new Error(`${key} must be a quoted Discord ID.`);
  }
  if (typeof config.movie !== "string" || !isAbsolute(config.movie))
    throw new Error("movie must be an absolute file path.");
  return config;
}

function loadConfig(filename) {
  return validateConfig(JSON.parse(readFileSync(filename, "utf8")));
}

function watchConfig(filename, current, onChange) {
  let lastError;
  const check = () => {
    let saved;
    try {
      saved = loadConfig(filename);
    } catch (error) {
      if (error.message !== lastError)
        console.warn(`Stage config update is incomplete: ${error.message}`);
      lastError = error.message;
      return;
    }
    lastError = undefined;
    if (
      saved.guildId !== current.guildId ||
      saved.channelId !== current.channelId ||
      saved.movie !== current.movie
    )
      onChange(new Error("Saved Stage config changed. Restarting the relay."));
  };
  const timer = setInterval(check, 1000).unref();
  check();
  return () => clearInterval(timer);
}

function bounded(task, signal, message, ms = 35000) {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(ms)]);
  return new Promise((resolve, reject) => {
    const abort = () =>
      reject(signal.aborted ? signal.reason : new Error(message));
    deadline.addEventListener("abort", abort, { once: true });
    if (deadline.aborted) abort();
    Promise.resolve(task)
      .then(resolve, reject)
      .finally(() => {
        deadline.removeEventListener("abort", abort);
      });
  });
}

function speaker(state, channelId) {
  return (
    state?.channelId === channelId &&
    state.suppress === false &&
    state.requestToSpeakTimestamp == null &&
    state.serverMute !== true
  );
}

async function waitForSpeaker(channel, currentVoice, allowPromotion, signal) {
  let promoted = false;
  console.log("Waiting for Stage speaker access.");
  while (!signal.aborted) {
    const state = currentVoice();
    if (speaker(state, channel.id)) return;
    if (
      state?.channelId === channel.id &&
      state.serverMute !== true &&
      ((state.suppress === false && state.requestToSpeakTimestamp != null) ||
        (state.suppress === true && !promoted && allowPromotion()))
    ) {
      promoted = true;
      try {
        await bounded(
          state.setSuppressed(false),
          signal,
          "Speaker promotion timed out.",
          7000,
        );
        if (speaker(currentVoice(), channel.id)) return;
      } catch (error) {
        signal.throwIfAborted();
        console.warn(`Speaker promotion failed: ${error.message}`);
      }
    }
    await delay(750, undefined, { signal });
  }
  signal.throwIfAborted();
}

function systemWatchdog() {
  if (!process.env.NOTIFY_SOCKET || !process.env.WATCHDOG_USEC) return;
  const ping = () => {
    const notify = spawn("/usr/bin/systemd-notify", ["WATCHDOG=1"], {
      stdio: "ignore",
      timeout: 3000,
    });
    notify.on("error", () => {});
  };
  ping();
  return setInterval(ping, 5000);
}

async function run(config, token) {
  const api = await import("@dank074/discord-video-stream");
  const { Client } = require("@lng2004/discord.js-selfbot-v13");
  const client = new Client({ checkUpdate: false });
  const streamer = new api.Streamer(client);
  const stop = new AbortController();
  const { signal } = stop;
  const fail = (error) => stop.abort(error);
  let stopping = false;
  const terminate = () => {
    stopping = true;
    fail(new Error("Service stop requested."));
  };
  process.once("SIGTERM", terminate);
  process.once("SIGINT", terminate);
  client.on("error", fail);
  client.on("invalidated", () =>
    fail(new Error("Discord session invalidated.")),
  );
  client.on("shardDisconnect", () =>
    fail(new Error("Discord gateway disconnected.")),
  );
  const watchdog = systemWatchdog();
  const stopWatching = watchConfig(configPath, config, fail);
  try {
    await bounded(
      Promise.all([once(client, "ready", { signal }), client.login(token)]),
      signal,
      "Discord login timed out.",
      50000,
    );
    const guild = client.guilds.cache.get(config.guildId);
    const channel = guild?.channels.cache.get(config.channelId);
    if (channel?.type !== "GUILD_STAGE_VOICE")
      throw new Error("Configured Discord Stage was not found.");
    const permissions = () => channel.permissionsFor(client.user);
    if (!permissions()?.has(["VIEW_CHANNEL", "CONNECT", "STREAM"]))
      throw new Error(
        "Stage account needs View Channel, Connect, and Video permissions.",
      );
    let playing;
    let joined = false;
    client.on("voiceStateUpdate", (_previous, state) => {
      if (state.id !== client.user.id) return;
      if (state.channelId !== channel.id && joined)
        fail(new Error("Disconnected from the Stage."));
      else if (playing && !speaker(state, channel.id))
        playing.abort(new Error("Stage speaker access was removed."));
    });
    await bounded(
      streamer.joinVoiceChannel(channel),
      signal,
      "Stage voice connection timed out.",
    );
    joined = true;
    const currentVoice = () => guild.voiceStates.cache.get(client.user.id);
    let firstSpeaker = true;
    while (!signal.aborted) {
      await waitForSpeaker(
        channel,
        currentVoice,
        () => firstSpeaker && permissions()?.has("MUTE_MEMBERS"),
        signal,
      );
      firstSpeaker = false;
      playing = new AbortController();
      if (!speaker(currentVoice(), channel.id)) {
        playing = null;
        continue;
      }
      console.log("Stage speaker confirmed. Looping the movie at 720p30.");
      try {
        await playMovie(
          api,
          streamer,
          config.movie,
          AbortSignal.any([signal, playing.signal]),
          fail,
        );
      } catch (error) {
        if (signal.aborted || !playing.signal.aborted || error.fatal)
          throw signal.aborted ? signal.reason : error;
      } finally {
        playing = null;
        streamer.stopStream();
      }
    }
  } catch (error) {
    if (!stopping) throw error;
  } finally {
    stopWatching();
    clearInterval(watchdog);
    fail(new Error("Ending Stage session."));
    try {
      streamer.leaveVoice();
    } catch {}
    try {
      await client.destroy();
    } catch {}
  }
}

async function main() {
  if (process.argv[2] === "--check-media") {
    const frames = await checkMedia(
      process.argv[3] || loadConfig(configPath).movie,
    );
    console.log(`VAAPI check passed with ${frames} video frames at 720p30.`);
    return;
  }
  let config, token;
  try {
    config = loadConfig(configPath);
    token = readFileSync(
      join(process.env.CREDENTIALS_DIRECTORY || CONFIG_DIR, "discord-token"),
      "utf8",
    ).trim();
    if (!token) throw new Error("The Stage account credential is empty.");
  } catch (error) {
    console.error(`Stage configuration: ${error.message}`);
    process.exit(78);
  }
  try {
    await run(config, token);
    process.exit(0);
  } catch (error) {
    console.error(
      `Stage relay: ${String(error.message || error).replaceAll(token, "[redacted]")}`,
    );
    process.exit(1);
  }
}

if (require.main === module)
  void main().catch((error) => {
    console.error(error.message);
    process.exit(1);
  });

module.exports = {
  bounded,
  speaker,
  validateConfig,
  waitForSpeaker,
  watchConfig,
};
