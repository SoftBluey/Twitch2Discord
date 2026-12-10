"use strict";

function youtubeSource(input) {
  if (typeof input !== "string") return null;
  const link = input.trim().replace(/^<([^<>]+)>$/, "$1");
  if (!/^https?:\/\//i.test(link) || /\s|[\x00-\x1f]/.test(link)) return null;
  let url;
  try {
    url = new URL(link);
  } catch {
    return null;
  }
  if (url.username || url.password || url.port) return null;
  const host = url.hostname;
  const short = host === "youtu.be";
  if (
    !short &&
    !["youtube.com", "www.youtube.com", "m.youtube.com"].includes(host)
  )
    return null;
  const path = url.pathname.replace(/\/$/, "");
  const videoId = short
    ? path.slice(1)
    : path === "/watch"
      ? url.searchParams.get("v")
      : /^\/(?:shorts|live|embed)\/([^/]+)$/.exec(path)?.[1];
  if (videoId && /^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
    return {
      platform: "youtube",
      kind: "watch",
      id: `youtube:video:${videoId}`,
      name: `YouTube ${videoId}`,
      label: "YouTube",
      url: `https://www.youtube.com/watch?v=${videoId}`,
    };
  }
  if (short) return null;
  let channel;
  try {
    channel = decodeURIComponent(path).replace(/\/live$/i, "");
  } catch {
    return null;
  }
  const handle = /^\/@([\p{L}\p{M}\p{N}_.-]{3,30})$/u.exec(channel);
  const legacy = /^\/(c|user)\/([a-zA-Z0-9_.-]{1,100})$/.exec(channel);
  const channelId = /^\/channel\/(UC[a-zA-Z0-9_-]{22})$/.exec(channel);
  if (!handle && !legacy && !channelId) return null;
  if (handle) channel = `/@${handle[1].normalize("NFC").toLowerCase()}`;
  if (legacy) channel = `/${legacy[1]}/${legacy[2].toLowerCase()}`;
  return {
    platform: "youtube",
    kind: "live",
    id: `youtube:${channel}`,
    name: handle ? `@${handle[1]}` : (legacy || channelId).at(-1),
    label: "YouTube",
    url: `https://www.youtube.com${channel.split("/").map(encodeURIComponent).join("/").replace("%40", "@")}/live`,
  };
}

function formatArgs(config, kind) {
  const height = `[height<=${Math.max(config.height, 360)}]`;
  const fps = `[fps<=?${Math.max(config.fps, 30)}]`;
  const protocols = kind === "live" ? ["^=m3u8"] : ["=https", "^=m3u8"];
  const selectors = [fps, ""].flatMap((cap) =>
    protocols.flatMap((protocol) => {
      const stream = `[protocol${protocol}]`;
      const video = `${stream}${height}${cap}`;
      if (!config.includeAudio) return [`bv*${video}`];
      return kind === "live"
        ? [`b${video}`, `bv${video}+ba${stream}`]
        : [`bv${video}+ba${stream}`, `b${video}`];
    }),
  );
  return ["-f", selectors.join("/"), "-S", "vcodec:h264,res,fps,acodec:aac"];
}

function youtubeTitle(title, fallback) {
  return typeof title === "string"
    ? title
        .replace(/[\p{Cc}\p{Cf}]/gu, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 90) || fallback
    : fallback;
}

module.exports = { youtubeSource, formatArgs, youtubeTitle };
