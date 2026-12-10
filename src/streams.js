"use strict";

const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { Limiter, abortable } = require("./async");
const { formatArgs, youtubeTitle } = require("./youtube");
const execute = promisify(execFile);

const offline =
  /(?:is offline|not currently live|is not live|no live streams? (?:are )?(?:currently )?available|not broadcasted this|live event will begin|will begin in)/i;

class Streams {
  constructor(config, run = execute) {
    this.config = config;
    this.run = run;
    this.limiter = new Limiter(config.probeConcurrency);
    this.cache = new Map();
    this.pending = new Map();
    this.shutdown = new AbortController();
  }

  exec(args, timeout, signal) {
    return this.limiter.run(
      () =>
        this.run(
          this.config.ytDlpPath,
          ["--no-config", "--no-warnings", "--no-playlist", ...args],
          {
            timeout,
            signal,
            killSignal: "SIGKILL",
            encoding: "utf8",
            maxBuffer: 1024 * 1024,
            windowsHide: true,
          },
        ),
      signal,
    );
  }

  check(source, signal, fresh = false) {
    if (this.shutdown.signal.aborted)
      return Promise.reject(new Error("Stream checks stopped"));
    const cached = this.cache.get(source.id);
    if (!fresh && cached && Date.now() - cached.at < this.config.probeCacheMs)
      return abortable(Promise.resolve(cached.state), signal);
    if (!this.pending.has(source.id)) {
      const task = this.probe(source, this.shutdown.signal)
        .then((state) => {
          if (this.cache.size >= 256)
            this.cache.delete(this.cache.keys().next().value);
          this.cache.set(source.id, { at: Date.now(), state });
          return state;
        })
        .finally(() => this.pending.delete(source.id));
      this.pending.set(source.id, task);
    }
    return abortable(this.pending.get(source.id), signal);
  }

  async probe(source, signal) {
    try {
      if (source.platform === "youtube") {
        const { stdout } = await this.youtube(
          source,
          ["--print", "%(live_status)s"],
          this.config.probeTimeoutMs,
          signal,
        );
        const status = stdout.trim();
        if (status === "is_live") return "online";
        return ["is_upcoming", "not_live", "was_live", "post_live"].includes(
          status,
        )
          ? "offline"
          : "unknown";
      }
      await this.exec(
        ["--skip-download", "--simulate", "--", source.url],
        this.config.probeTimeoutMs,
        signal,
      );
      return "online";
    } catch (error) {
      signal.throwIfAborted();
      return offline.test(String(error.stderr || "")) ? "offline" : "unknown";
    }
  }

  youtube(source, args, timeout, signal) {
    return this.exec(
      [
        "--js-runtimes",
        `node:${process.execPath}`,
        "--simulate",
        ...args,
        "--",
        source.url,
      ],
      timeout,
      signal,
    );
  }

  async inspect(source, signal) {
    let info;
    try {
      const { stdout } = await this.youtube(
        source,
        ["--print", "%(.{title,live_status,duration})j"],
        this.config.probeTimeoutMs,
        signal,
      );
      info = JSON.parse(stdout);
    } catch (error) {
      signal.throwIfAborted();
      if (offline.test(String(error.stderr || "")))
        throw new Error("That YouTube broadcast is not live yet.");
      throw new Error(
        "Could not open that YouTube link. Check that it is publicly playable and try again.",
      );
    }
    const name = youtubeTitle(info.title, source.name);
    if (info.live_status === "is_live")
      return { ...source, kind: "live", name };
    if (info.live_status === "is_upcoming")
      throw new Error("That YouTube broadcast is not live yet.");
    if (!Number.isFinite(info.duration) || info.duration <= 0)
      throw new Error(
        "YouTube has not made that video available for playback yet.",
      );
    if (info.duration > this.config.youtubeMaxVideoSeconds)
      throw new Error(
        `That video exceeds the ${this.config.youtubeMaxVideoSeconds.toLocaleString("en-US")}-second limit.`,
      );
    return { ...source, kind: "video", name, duration: info.duration };
  }

  async availability(sources, signal, fresh = false) {
    return Promise.all(
      sources.map(async (source) => ({
        source,
        state: await this.check(source, signal, fresh),
      })),
    );
  }

  async resolve(source, signal) {
    if (source.platform === "youtube")
      return this.resolveYouTube(source, signal);
    const { stdout } = await this.exec(
      ["-f", this.config.twitchFormat, "-g", "--", source.url],
      this.config.resolveTimeoutMs,
      signal,
    );
    const lines = stdout.trim().split(/\r?\n/).filter(Boolean);
    if (lines.length !== 1 || !/^https?:\/\//i.test(lines[0]))
      throw new Error(
        "Expected one combined video/audio stream URL; check twitchFormat.",
      );
    return lines[0];
  }

  async resolveYouTube(source, signal) {
    const { stdout } = await this.youtube(
      source,
      [
        ...formatArgs(this.config, source.kind),
        "--print",
        "%(.{url,http_headers,requested_formats,live_status,duration})j",
      ],
      this.config.resolveTimeoutMs,
      signal,
    );
    const info = JSON.parse(stdout);
    if (source.kind === "live" && info.live_status !== "is_live")
      throw new Error("YouTube channel is no longer live.");
    if (
      source.kind === "video" &&
      (!Number.isFinite(info.duration) ||
        info.duration <= 0 ||
        info.duration > this.config.youtubeMaxVideoSeconds ||
        info.live_status === "is_live")
    )
      throw new Error(
        "YouTube no longer has this link available as a video within the duration limit.",
      );
    const formats = info.requested_formats || [info];
    if (
      !formats.length ||
      formats.length > 2 ||
      formats.some(({ url }) => !/^https:\/\/[^\s]+$/i.test(url))
    )
      throw new Error("YouTube did not provide playable HTTPS inputs.");
    return {
      inputs: formats.map(({ url, http_headers }) => ({
        url,
        headers: http_headers || info.http_headers,
      })),
    };
  }

  close() {
    this.shutdown.abort();
  }
}

module.exports = { Streams };
