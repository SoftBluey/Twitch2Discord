"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const {
  bounded,
  speaker,
  validateConfig,
  waitForSpeaker,
  watchConfig,
} = require("../stage-loop/index");
const { encodeArgs } = require("../stage-loop/playback");

test("Stage loop allows playback only after speaker promotion is confirmed", () => {
  const channelId = "222222222222222222";
  const voice = { channelId, suppress: false };
  assert.equal(speaker(voice, channelId), true);
  assert.equal(speaker({ ...voice, suppress: true }, channelId), false);
  assert.equal(
    speaker({ ...voice, requestToSpeakTimestamp: 42 }, channelId),
    false,
  );
  assert.equal(speaker({ ...voice, serverMute: true }, channelId), false);
  assert.equal(speaker({ ...voice, channelId: null }, channelId), false);
});

test("the movie path is passed literally and loops at 720p30 using the GPU", () => {
  const movie = "/srv/media/movie with spaces.mov";
  const config = {
    guildId: "111111111111111111",
    channelId: "222222222222222222",
    movie,
  };
  assert.equal(validateConfig(config).movie, movie);
  const args = encodeArgs(movie);
  assert.equal(args[args.indexOf("-i") + 1], movie);
  assert.equal(args[args.indexOf("-stream_loop") + 1], "-1");
  assert.equal(args[args.indexOf("-r") + 1], "30");
  assert.match(args[args.indexOf("-vf") + 1], /scale_vaapi=w=1280:h=720/);
  assert.throws(
    () => validateConfig({ ...config, movie: "relative.mov" }),
    /absolute/,
  );
});

test("the saved Stage link supplies both IDs and invalid links cannot select an old destination", () => {
  const stageUrl =
    "https://discord.com/channels/333333333333333333/444444444444444444";
  const config = {
    guildId: "111111111111111111",
    channelId: "222222222222222222",
    movie: "/srv/media/movie.mov",
  };
  assert.deepEqual(validateConfig({ ...config, stageUrl }), {
    stageUrl,
    guildId: "333333333333333333",
    channelId: "444444444444444444",
    movie: config.movie,
  });
  assert.throws(
    () =>
      validateConfig({
        ...config,
        stageUrl: "https://discord.com/channels/@me/444444444444444444",
      }),
    /Stage channel link/,
  );
});

test("saving a different Stage link initiates a reconnect", async (t) => {
  const dir = fs.mkdtempSync(join(tmpdir(), "stage-loop-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filename = join(dir, "config.json");
  const before = {
    stageUrl:
      "https://discord.com/channels/111111111111111111/222222222222222222",
    movie: "/srv/media/movie.mov",
  };
  fs.writeFileSync(filename, JSON.stringify(before));
  let stop;
  let timer;
  try {
    const changed = new Promise((resolve, reject) => {
      stop = watchConfig(filename, validateConfig(before), resolve);
      timer = setTimeout(
        () => reject(new Error("The saved target change was not detected.")),
        3500,
      );
    });
    const pending = join(dir, "pending.json");
    fs.writeFileSync(
      pending,
      JSON.stringify({
        ...before,
        stageUrl:
          "https://discord.com/channels/333333333333333333/444444444444444444",
      }),
    );
    fs.renameSync(pending, filename);
    assert.match((await changed).message, /Saved Stage config changed/);
  } finally {
    stop?.();
    clearTimeout(timer);
  }
});

test("session cancellation abandons a stuck Discord call", async () => {
  const controller = new AbortController();
  const stuck = bounded(new Promise(() => {}), controller.signal, "Timed out.");
  controller.abort(new Error("Stage voice connection lost."));
  await assert.rejects(stuck, /Stage voice connection lost/);
});

test("the relay can become a speaker using only its own Stage voice state", async () => {
  const channel = { id: "222222222222222222" };
  const voice = {
    channelId: channel.id,
    suppress: true,
    async setSuppressed(value) {
      assert.equal(value, false);
      this.suppress = value;
    },
  };
  await waitForSpeaker(
    channel,
    () => voice,
    () => true,
    new AbortController().signal,
  );
  assert.equal(speaker(voice, channel.id), true);
});
