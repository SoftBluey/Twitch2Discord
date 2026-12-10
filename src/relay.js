"use strict";

const { EventEmitter } = require("node:events");
const { delay } = require("./async");

class Relay extends EventEmitter {
  constructor(config, streams, media, log) {
    super();
    Object.assign(this, { config, streams, media, log });
    this.override = null;
    this.videoRequests = [];
    this.refreshLive = false;
    this.current = null;
    this.state = "idle";
    this.generation = 0;
    this.attempt = null;
    this.stopped = false;
    this.lastSwitchAt = 0;
    this.failedUntil = new Map();
    this.offlineCount = 0;
  }

  change(source, reason = "selection changed") {
    this.override = source;
    this.videoRequests.length = 0;
    this.refreshLive = false;
    this.offlineCount = 0;
    this.lastSwitchAt = Date.now();
    this.failedUntil.clear();
    this.interrupt(reason);
  }

  get videoRequest() {
    return this.videoRequests[0];
  }

  videoQueueError(sources) {
    const ids = new Set(this.videoRequests.map(({ source }) => source.id));
    if (sources.some(({ id }) => ids.has(id)))
      return "A requested video is already playing or waiting.";
    if (
      this.videoRequests.length + sources.length >
      this.config.youtubeVideoQueueLimit + 1
    )
      return `The queue can hold ${this.config.youtubeVideoQueueLimit} waiting videos.`;
    return null;
  }

  enqueueVideos(sources, requesterId, channel, replace = false) {
    if (replace) this.videoRequests.length = 0;
    const failure = this.videoQueueError(sources);
    if (failure) return failure;
    const starting = !this.videoRequest;
    this.videoRequests.push(
      ...sources.map((source) => ({ source, requesterId, channel })),
    );
    if (starting) {
      this.refreshLive = true;
      this.lastSwitchAt = Date.now();
      this.interrupt("YouTube video request");
    }
    return null;
  }

  skipVideo() {
    if (!this.videoRequest) return null;
    const { source } = this.videoRequests.shift();
    this.interrupt("YouTube video skipped");
    return source;
  }

  interrupt(reason = "restart requested") {
    this.generation++;
    this.attempt?.abort(new Error(reason));
    this.emit("selection", this.generation);
  }

  stop() {
    this.stopped = true;
    this.interrupt("shutdown");
  }

  available(source) {
    return (this.failedUntil.get(source.id) || 0) <= Date.now();
  }

  async candidates(signal) {
    const override = this.override;
    if (override) {
      const state = await this.streams.check(
        override,
        signal,
        this.refreshLive,
      );
      signal.throwIfAborted();
      if (state === "unknown") {
        this.offlineCount = 0;
        return [];
      }
      if (state === "online") {
        this.offlineCount = 0;
        if (this.refreshLive && this.config.returnToPriority === "automatic") {
          const priority = await this.priorityCandidates(signal);
          signal.throwIfAborted();
          if (
            priority[0] &&
            !priority[0].fallback &&
            priority[0].id !== override.id
          ) {
            this.override = null;
            return priority;
          }
        }
        this.refreshLive = false;
        return [override];
      }
      if (++this.offlineCount < this.config.offlineConfirmations) return [];
      this.override = null;
      this.offlineCount = 0;
      this.emit("overrideEnded", override);
    }
    return this.priorityCandidates(signal);
  }

  async priorityCandidates(signal) {
    const states = await this.streams.availability(
      this.config.sources,
      signal,
      this.refreshLive,
    );
    signal.throwIfAborted();
    this.refreshLive = false;
    return states
      .filter(
        (entry) => entry.state === "online" && this.available(entry.source),
      )
      .map((entry) => entry.source);
  }

  async run() {
    let failures = 0;
    while (!this.stopped) {
      const attempt = new AbortController();
      this.attempt = attempt;
      const { signal } = attempt;
      const generation = this.generation;
      const request = this.videoRequest;
      let madeProgress = false;
      try {
        this.state = "checking";
        const candidates = request
          ? [request.source]
          : await this.candidates(signal);
        for (const source of candidates) {
          signal.throwIfAborted();
          try {
            this.state = "resolving";
            const input = await this.streams.resolve(source, signal);
            signal.throwIfAborted();
            if (generation !== this.generation) break;
            this.current = source;
            this.state = "starting";
            this.log.info(`Starting ${source.name}`);
            await this.media.play(source, input, signal, () => {
              if (signal.aborted || generation !== this.generation) return;
              madeProgress = true;
              this.state = "playing";
              this.emit("playing", source);
            });
            signal.throwIfAborted();
            // A normally ended stream must still be rechecked before reuse.
            break;
          } catch (error) {
            if (error.fatal) throw error;
            if (signal.aborted) break;
            if (request) this.emit("videoFailed", request);
            else
              this.failedUntil.set(
                source.id,
                Date.now() + this.config.failedSourceCooldownMs,
              );
            this.log.warn(
              `Playback failed for ${source.name}: ${error.message}`,
            );
          } finally {
            this.current = null;
          }
        }
      } catch (error) {
        if (error.fatal) throw error;
        if (!signal.aborted) this.log.warn(error);
      } finally {
        this.current = null;
        this.state = this.stopped ? "stopped" : "idle";
      }
      if (request && !signal.aborted) {
        this.videoRequests.shift();
        failures = 0;
        continue;
      }
      if (!signal.aborted && !this.stopped) {
        failures = madeProgress ? 0 : Math.min(failures + 1, 6);
        const wait = Math.min(
          this.config.retryMaxMs,
          this.config.pollIntervalMs * 2 ** Math.max(0, failures - 1),
        );
        await delay(wait, signal).catch(() => {});
      }
      if (signal.aborted) failures = 0;
    }
  }
}

module.exports = { Relay };
