"use strict";

const { twitchSource } = require("./config");
const { youtubeSource } = require("./youtube");
const { Votes } = require("./votes");
const HELP = {
  help: "Show commands",
  now: "Current stream",
  status: "Playback and vote status",
  priority: "Configured streamers, in order",
  check: "Check which streamers are live",
  suggest: "<Twitch channel or YouTube link> — Suggest a stream or video",
  queue: "[YouTube links] — Show the video queue or suggest up to five videos",
  remove: "<position> — Remove your waiting video (moderators can remove any)",
  yes: "Vote yes",
  no: "Vote no",
  vote: "Current vote",
  play: "<Twitch channel or YouTube link> — Replace playback and clear waiting videos (moderator)",
  skip: "Skip the current video (moderator)",
  auto: "Clear the video queue and use the priority list (moderator)",
  cancel: "Cancel a vote or pending selection (moderator)",
  restart: "Retry playback (moderator)",
};

function displayName(source) {
  return source.name.replace(/[\\`*_~|\[\]<>]/g, "\\$&");
}

class Commands {
  constructor(config, client, guild, voice, relay, streams, log) {
    Object.assign(this, { config, client, guild, voice, relay, streams, log });
    this.closed = false;
    this.pendingSuggestion = false;
    this.request = 0;
    this.checking = false;
    this.monitoring = false;
    this.lastCheck = 0;
    this.cooldowns = new Map();
    this.prompted = new Set();
    this.lookup = new AbortController();
    this.aliases = new Map(
      Object.entries(config.commands).flatMap(([key, names]) =>
        names.map((name) => [name, key]),
      ),
    );
    this.votes = new Votes(
      config,
      () => this.members(),
      (vote, approved, counts) => this.finishVote(vote, approved, counts),
    );
    this.onSelection = () => {
      this.request++;
      this.votes.clear();
      this.lookup.abort();
      this.lookup = new AbortController();
      this.prompted.clear();
    };
    relay.on("selection", this.onSelection);
    this.onEnded = (source) => {
      void this.say(
        this.defaultChannel(),
        `${displayName(source)} is offline. Back to the priority list.`,
      );
    };
    relay.on("overrideEnded", this.onEnded);
    this.onVideoFailed = ({ source, channel }) => {
      void this.say(
        channel,
        `Could not play **${displayName(source)}**. Moving on.`,
      );
    };
    relay.on("videoFailed", this.onVideoFailed);
    this.lastAnnouncement = null;
    this.onPlaying = (source) => {
      if (
        !config.nowShowingChannelId ||
        (source.kind !== "video" && this.lastAnnouncement === source.id)
      )
        return;
      this.lastAnnouncement = source.id;
      void this.say(
        guild.channels.cache.get(config.nowShowingChannelId),
        `Now playing: **${displayName(source)}**\n${source.url}\nWatch: https://discord.com/channels/${config.guildId}/${config.channelId}`,
      ).then((sent) => {
        if (!sent && this.lastAnnouncement === source.id)
          this.lastAnnouncement = null;
      });
    };
    relay.on("playing", this.onPlaying);
  }

  usage(key) {
    return `${this.config.commandPrefix}${this.config.commands[key][0]}`;
  }
  defaultChannel() {
    return (
      this.guild.channels.cache.get(this.config.commandChannelId) ||
      this.lastChannel
    );
  }
  members() {
    return new Set(
      [...this.voice.members.values()]
        .filter((m) => !m.user?.bot && m.id !== this.client.user.id)
        .map((m) => m.id),
    );
  }
  moderator(message) {
    return (
      message.author.id === this.guild.ownerId ||
      this.config.moderatorUserIds.includes(message.author.id) ||
      this.config.moderatorRoleIds.some((id) =>
        message.member?.roles?.cache?.has(id),
      ) ||
      Boolean(
        message.member?.permissions?.has("ADMINISTRATOR") ||
        message.member?.permissions?.has("MANAGE_GUILD"),
      )
    );
  }

  async say(channel, text) {
    if (this.closed || !channel?.send) return false;
    let timer;
    try {
      await Promise.race([
        channel.send({
          content: text.slice(0, 2000),
          allowedMentions: { parse: [], repliedUser: false },
        }),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("Message send timed out")),
            10000,
          );
        }),
      ]);
      return true;
    } catch (error) {
      this.log.warn(`Message failed: ${error.message}`);
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  startVote(kind, selection, channel, requesterId) {
    const vote = this.votes.start({
      kind,
      ...selection,
      channel,
      requesterId,
      generation: this.relay.generation,
    });
    if (!vote)
      return this.say(
        channel,
        `A vote is already open. Use ${this.usage("vote")}.`,
      );
    if (kind === "videos" && this.config.voteMinimumYes === 1) {
      const counts = this.votes.counts(vote);
      if (counts.eligible === 1 && counts.yes === 1) {
        this.votes.finish(vote.id);
        return;
      }
    }
    const action =
      kind === "auto"
        ? "Return to the priority list?"
        : kind === "videos"
          ? `${this.relay.videoRequest ? "Queue" : "Play"} ${selection.videos.map((source) => `**${displayName(source)}**`).join(", ")}?`
          : `Switch to **${displayName(selection.source)}**?`;
    return this.say(
      channel,
      `${action} ${this.usage("yes")} / ${this.usage("no")} — ${Math.ceil(this.config.voteDurationMs / 1000)} seconds. Only current voice listeners count.`,
    );
  }

  finishVote(vote, approved, counts) {
    if (this.closed || vote.generation !== this.relay.generation) return;
    const result = approved ? ` ${this.applySelection(vote)}` : "";
    void this.say(
      vote.channel,
      `${approved ? "Vote passed." : "Vote did not pass."} ${counts.yes} yes, ${counts.no} no.${result}`,
    );
  }

  applySelection({ kind, source, videos, requesterId, channel }) {
    if (kind === "videos") {
      const queued = Boolean(this.relay.videoRequest);
      const failure = this.relay.enqueueVideos(videos, requesterId, channel);
      if (failure) return failure;
      return queued
        ? `Added ${videos.length === 1 ? `**${displayName(videos[0])}**` : `${videos.length} videos`} to the queue.`
        : `Starting **${displayName(videos[0])}**.${videos.length > 1 ? ` ${videos.length - 1} more in the queue.` : ""}`;
    }
    this.relay.change(kind === "auto" ? null : source, "selection approved");
    return kind === "auto"
      ? "Back to the priority list."
      : `Switching to ${displayName(source)}.`;
  }

  async selectionFor(source, signal) {
    if (source.kind === "watch") return this.streams.inspect(source, signal);
    const state = await this.streams.check(source, signal);
    if (state === "online") return source;
    if (state === "offline")
      throw new Error(`${displayName(source)} is offline.`);
    throw new Error(
      `Could not check ${source.platform === "youtube" ? "YouTube" : "Twitch"}. Try again later.`,
    );
  }

  async suggest(message, args, queueOnly = false) {
    const { config, relay } = this;
    if (!config.suggestionsEnabled)
      return this.say(message.channel, "Suggestions are disabled.");
    if (
      config.suggestionsRequireVoice &&
      !this.members().has(message.author.id)
    )
      return this.say(
        message.channel,
        "Join the voice channel to suggest playback.",
      );
    if (this.pendingSuggestion || this.votes.active)
      return this.say(
        message.channel,
        "A suggestion or vote is already in progress.",
      );
    const targets = args.map(
      (arg) => youtubeSource(arg) || (!queueOnly && twitchSource(arg)),
    );
    if (
      !targets.length ||
      targets.length > (queueOnly ? 5 : 1) ||
      targets.some(
        (source) => !source || (queueOnly && source.kind !== "watch"),
      )
    )
      return this.say(
        message.channel,
        queueOnly
          ? `Usage: ${this.usage("queue")} <YouTube video link> [up to five links separated by spaces]`
          : `Usage: ${this.usage("suggest")} <Twitch channel or YouTube link>`,
      );
    const duplicate = targets.find(
      ({ id }) =>
        id === relay.current?.id ||
        id === relay.override?.id ||
        relay.videoRequests.some(({ source }) => id === source.id),
    );
    if (duplicate)
      return this.say(
        message.channel,
        "That link or channel is already selected or waiting.",
      );
    if (new Set(targets.map(({ id }) => id)).size !== targets.length)
      return this.say(
        message.channel,
        "Use each video link only once per request.",
      );
    const now = Date.now();
    for (const [id, until] of this.cooldowns)
      if (until <= now) this.cooldowns.delete(id);
    const wait = Math.max(
      (this.cooldowns.get(message.author.id) || 0) - now,
      relay.videoRequest && targets.every(({ kind }) => kind === "watch")
        ? 0
        : relay.lastSwitchAt + config.switchCooldownMs - now,
    );
    if (wait > 0)
      return this.say(
        message.channel,
        `Try again in ${Math.ceil(wait / 1000)} seconds.`,
      );
    if (this.cooldowns.size >= 1000)
      return this.say(message.channel, "Too many requests. Try again later.");
    this.cooldowns.set(message.author.id, now + config.suggestionCooldownMs);
    this.pendingSuggestion = true;
    const request = this.request;
    const generation = relay.generation;
    const { signal } = this.lookup;
    try {
      const sources = await Promise.all(
        targets.map((source) => this.selectionFor(source, signal)),
      );
      if (
        this.closed ||
        request !== this.request ||
        generation !== relay.generation
      )
        return;
      const videos = sources.every(({ kind }) => kind === "video");
      if (queueOnly && !videos)
        return this.say(
          message.channel,
          `The video queue accepts finished videos. Suggest a live broadcast with ${this.usage("suggest")}.`,
        );
      if (videos) {
        const failure = relay.videoQueueError(sources);
        if (failure) return this.say(message.channel, failure);
      } else {
        const wait = relay.lastSwitchAt + config.switchCooldownMs - Date.now();
        if (wait > 0)
          return this.say(
            message.channel,
            `Try again in ${Math.ceil(wait / 1000)} seconds.`,
          );
      }
      const selection = videos ? { videos: sources } : { source: sources[0] };
      const kind = videos ? "videos" : "custom";
      if (
        config.suggestionsRequireVoice &&
        !this.members().has(message.author.id)
      )
        return this.say(
          message.channel,
          "You left the voice channel. Suggest again after joining.",
        );
      if (!this.members().size) {
        if (!config.allowEmptyVoiceSwitch)
          return this.say(
            message.channel,
            "No listeners are in voice to vote.",
          );
        return this.say(
          message.channel,
          this.applySelection({
            kind,
            ...selection,
            requesterId: message.author.id,
            channel: message.channel,
          }),
        );
      }
      return this.startVote(
        kind,
        selection,
        message.channel,
        message.author.id,
      );
    } catch (error) {
      if (request === this.request && !this.closed)
        return this.say(message.channel, error.message);
    } finally {
      this.pendingSuggestion = false;
    }
  }

  async check(channel) {
    if (this.checking) return this.say(channel, "A check is already running.");
    const remaining =
      this.config.priorityCheckCooldownMs - (Date.now() - this.lastCheck);
    if (remaining > 0)
      return this.say(
        channel,
        `Try again in ${Math.ceil(remaining / 1000)} seconds.`,
      );
    this.checking = true;
    this.lastCheck = Date.now();
    try {
      const states = await this.streams.availability(
        this.config.sources,
        this.lookup.signal,
      );
      return this.say(
        channel,
        states
          .map(
            ({ source, state }) =>
              `${source.priority}. ${displayName(source)}: ${state}${source.platform === "youtube" ? " (YouTube)" : ""}${source.fallback ? " (fallback)" : ""}`,
          )
          .join("\n"),
      );
    } catch (error) {
      if (!this.closed) this.log.warn(error);
    } finally {
      this.checking = false;
    }
  }

  showQueue(channel) {
    const [active, ...waiting] = this.relay.videoRequests;
    if (!active)
      return this.say(
        channel,
        `The video queue is empty.${this.config.suggestionsEnabled ? ` Use ${this.usage("suggest")} <YouTube link> to request a video.` : ""}`,
      );
    return this.say(
      channel,
      [
        `Current video request: **${displayName(active.source)}**`,
        ...waiting.map(({ source }, i) => `${i + 1}. ${displayName(source)}`),
        ...(waiting.length ? [] : ["No videos are waiting."]),
      ].join("\n"),
    );
  }

  removeVideo(message, position) {
    const index = /^\d{1,2}$/.test(position) ? Number(position) : 0;
    const entry = index > 0 && this.relay.videoRequests[index];
    if (!entry)
      return this.say(
        message.channel,
        `Choose a waiting video position from ${this.usage("queue")}.`,
      );
    if (entry.requesterId !== message.author.id && !this.moderator(message))
      return this.say(
        message.channel,
        "Only the requester or a moderator can remove that video.",
      );
    this.relay.videoRequests.splice(index, 1);
    return this.say(
      message.channel,
      `Removed **${displayName(entry.source)}**.`,
    );
  }

  async handle(message) {
    if (
      this.closed ||
      message.guild?.id !== this.config.guildId ||
      message.author.bot ||
      message.author.id === this.client.user.id
    )
      return;
    if (
      this.config.commandChannelId &&
      message.channel.id !== this.config.commandChannelId
    )
      return;
    const content = String(message.content || "").trim();
    if (
      !content.toLowerCase().startsWith(this.config.commandPrefix.toLowerCase())
    )
      return;
    this.lastChannel = message.channel;
    const [name = "", ...args] = content
      .slice(this.config.commandPrefix.length)
      .trim()
      .split(/\s+/);
    const command = this.aliases.get(name.toLowerCase());
    const argument = args.join(" ");
    const reply = (text) => this.say(message.channel, text);
    if (!command) return reply(`Unknown command. Use ${this.usage("help")}.`);
    if (command === "help")
      return reply(
        Object.entries(HELP)
          .filter(
            ([key]) => this.config.suggestionsEnabled || key !== "suggest",
          )
          .map(
            ([key, description]) =>
              `${this.usage(key)} — ${key === "queue" && !this.config.suggestionsEnabled ? "Show the video queue" : description}`,
          )
          .join("\n"),
      );
    if (command === "now")
      return reply(
        this.relay.current
          ? `${this.relay.state}: **${displayName(this.relay.current)}**`
          : "Nothing is playing.",
      );
    if (command === "status")
      return reply(
        `Playback: ${this.relay.state}${this.relay.current ? ` (${displayName(this.relay.current)})` : ""}\nLive selection: ${this.relay.override ? displayName(this.relay.override) : "priority list"}\nVideo requests: ${this.relay.videoRequests.length}\nListeners: ${this.members().size}\nVote: ${this.votes.active ? "open" : "none"}`,
      );
    if (command === "priority")
      return reply(
        this.config.sources
          .map(
            (s) =>
              `${s.priority}. ${displayName(s)}${s.platform === "youtube" ? " (YouTube)" : ""}${s.fallback ? " (fallback)" : ""}`,
          )
          .join("\n"),
      );
    if (command === "check") return this.check(message.channel);
    if (command === "suggest") return this.suggest(message, args);
    if (command === "queue")
      return argument
        ? this.suggest(message, args, true)
        : this.showQueue(message.channel);
    if (command === "remove") return this.removeVideo(message, argument);
    if (command === "vote") {
      const vote = this.votes.active;
      if (!vote) return reply("No vote is open.");
      const counts = this.votes.counts();
      return reply(
        `${vote.kind === "auto" ? "Priority list" : vote.kind === "videos" ? vote.videos.map(displayName).join(", ") : displayName(vote.source)}: ${counts.yes} yes, ${counts.no} no. ${Math.max(0, Math.ceil((vote.endsAt - Date.now()) / 1000))} seconds left.`,
      );
    }
    if (command === "yes" || command === "no") {
      if (!this.votes.active) return reply("No vote is open.");
      const counts = this.votes.cast(message.author.id, command);
      return reply(
        counts
          ? `Vote recorded: ${command}.`
          : "Join the voice channel to vote.",
      );
    }
    if (!this.moderator(message))
      return reply(
        "This command needs Manage Server permission or a configured moderator role.",
      );
    if (command === "skip" && !this.relay.videoRequest)
      return reply("There is no current video request to skip.");
    this.request++;
    this.lookup.abort();
    this.lookup = new AbortController();
    this.votes.clear();
    if (command === "cancel")
      return reply("Pending selection and vote cancelled.");
    if (command === "skip") {
      const skipped = this.relay.skipVideo();
      return reply(
        `Skipped **${displayName(skipped)}**.${this.relay.videoRequest ? ` Next up is **${displayName(this.relay.videoRequest.source)}**.` : " Returning to live playback."}`,
      );
    }
    if (command === "auto") {
      this.relay.change(null);
      return reply("Video queue cleared. Using the priority list.");
    }
    if (command === "restart") {
      this.relay.failedUntil.clear();
      this.relay.interrupt();
      return reply("Retrying playback.");
    }
    if (command === "play") {
      const target = youtubeSource(argument) || twitchSource(argument);
      if (!target)
        return reply(
          `Usage: ${this.usage("play")} <Twitch channel or YouTube link>`,
        );
      const request = this.request;
      const generation = this.relay.generation;
      try {
        const source = await this.selectionFor(target, this.lookup.signal);
        if (
          request !== this.request ||
          generation !== this.relay.generation ||
          this.closed
        )
          return;
        if (source.kind === "video") {
          this.relay.enqueueVideos(
            [source],
            message.author.id,
            message.channel,
            true,
          );
          return reply(
            `Starting **${displayName(source)}**. Waiting videos cleared.`,
          );
        }
        this.relay.change(source, "moderator selection");
        return reply(`Switching to ${displayName(source)}.`);
      } catch (error) {
        if (request === this.request && !this.closed)
          return reply(error.message);
      }
    }
  }

  async monitor() {
    if (
      this.closed ||
      this.monitoring ||
      this.relay.state !== "playing" ||
      this.relay.videoRequest ||
      this.relay.current?.kind === "video"
    )
      return;
    this.monitoring = true;
    const generation = this.relay.generation;
    try {
      const states = await this.streams.availability(
        this.config.sources,
        this.lookup.signal,
      );
      if (
        this.closed ||
        generation !== this.relay.generation ||
        this.relay.state !== "playing"
      )
        return;
      for (const { source, state } of states)
        if (state === "offline") this.prompted.delete(source.id);
      const top = states.find(
        (entry) =>
          entry.state === "online" && this.relay.available(entry.source),
      )?.source;
      if (!top || top.id === this.relay.current?.id) return;
      if (this.relay.override) {
        if (top.fallback || this.config.returnToPriority === "stay") return;
        if (this.config.returnToPriority === "automatic") {
          this.relay.change(null, "priority stream online");
          return;
        }
        if (
          !this.votes.active &&
          !this.pendingSuggestion &&
          this.members().size &&
          !this.prompted.has(top.id) &&
          this.defaultChannel()?.send
        ) {
          this.prompted.add(top.id);
          await this.startVote(
            "auto",
            { source: top },
            this.defaultChannel(),
            null,
          );
        }
      } else {
        const current = states.find(
          (entry) => entry.source.id === this.relay.current?.id,
        );
        if (
          top.priority < (this.relay.current?.priority || Infinity) ||
          current?.state === "offline"
        )
          this.relay.interrupt("priority changed");
      }
    } catch (error) {
      if (!this.closed && generation === this.relay.generation)
        this.log.warn(error);
    } finally {
      this.monitoring = false;
    }
  }

  close() {
    this.closed = true;
    this.lookup.abort();
    this.votes.clear();
    this.relay.off("selection", this.onSelection);
    this.relay.off("overrideEnded", this.onEnded);
    this.relay.off("videoFailed", this.onVideoFailed);
    this.relay.off("playing", this.onPlaying);
  }
}

module.exports = { Commands };
