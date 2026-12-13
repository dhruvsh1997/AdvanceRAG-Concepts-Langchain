// index.js
require('dotenv').config();
const { Client } = require('discord.js-selfbot-v13');
const { Manager } = require('erela.js');

// ---------------------------------------------------------------------
// CONFIG — every value sourced from .env. No fallback to a fake token;
// Lavalink connection fields fall back to the library's own stock
// defaults ONLY if you leave them blank in .env (annotated below).
// ---------------------------------------------------------------------
const CONFIG = {
  token: process.env.DISCORD_TOKEN || null, // source: .env DISCORD_TOKEN — null if unset

  lavalink: {
    host: process.env.LAVALINK_HOST || '127.0.0.1',           // source: .env LAVALINK_HOST, else stock default
    port: Number(process.env.LAVALINK_PORT) || 2333,          // source: .env LAVALINK_PORT, else stock default
    password: process.env.LAVALINK_PASSWORD || 'youshallnotpass', // source: .env LAVALINK_PASSWORD, else stock default
    secure: (process.env.LAVALINK_SECURE || 'false').toLowerCase() === 'true' // source: .env LAVALINK_SECURE
  },

  prefix: process.env.PREFIX || ','
};

if (!CONFIG.token) {
  console.error('[FATAL] DISCORD_TOKEN is not set in .env — cannot start.');
  process.exit(1);
}

const client = new Client({ checkUpdate: false });

// crash guards — a dead Lavalink node or a thrown player error must not
// take the whole selfbot process down
client.on('error', (err) => console.error('[Client error]', err));
process.on('unhandledRejection', (err) => console.error('[Unhandled rejection]', err));
process.on('uncaughtException', (err) => console.error('[Uncaught exception]', err));

client.manager = new Manager({
  nodes: [
    {
      host: CONFIG.lavalink.host,
      port: CONFIG.lavalink.port,
      password: CONFIG.lavalink.password,
      secure: CONFIG.lavalink.secure
    }
  ],
  // erela.js needs raw voice payloads forwarded to Discord — same shape
  // for a selfbot client as a bot client, discord.js-selfbot-v13 mirrors
  // discord.js's gateway/shard API here.
  send: (id, payload) => {
    const guild = client.guilds.cache.get(id);
    if (guild) guild.shard.send(payload);
  }
});

client.manager
  .on('nodeConnect', (node) =>
    console.log(`[Lavalink] Node "${node.options.identifier || node.options.host}" connected.`))
  .on('nodeError', (node, error) =>
    console.error(`[Lavalink] Node error: ${error.message}`))
  .on('nodeDisconnect', (node) =>
    console.warn(`[Lavalink] Node "${node.options.identifier || node.options.host}" disconnected.`))
  .on('trackStart', (player, track) => {
    const channel = client.channels.cache.get(player.textChannel);
    if (channel) channel.send(`🎶 Now playing: **${track.title}**`);
  })
  .on('trackError', (player, track, payload) => {
    const channel = client.channels.cache.get(player.textChannel);
    if (channel) channel.send(`Track errored: **${track.title}** — ${payload?.error || 'unknown error'}`);
  })
  .on('queueEnd', (player) => {
    const channel = client.channels.cache.get(player.textChannel);
    if (channel) channel.send('Queue ended — leaving voice.');
    player.destroy();
  });

client.on('raw', (d) => client.manager.updateVoiceState(d));

client.on('ready', () => {
  client.manager.init(client.user.id);
  console.log(`[READY] Logged in as ${client.user.username} (${client.user.id})`);
});

client.on('messageCreate', async (message) => {
  if (message.author.id !== client.user.id) return; // selfbot: only your own messages trigger it
  if (!message.content.startsWith(CONFIG.prefix)) return;

  const args = message.content.slice(CONFIG.prefix.length).trim().split(/ +/);
  const cmd = args.shift().toLowerCase();
  const player = client.manager.players.get(message.guild?.id);

  try {
    switch (cmd) {
      case 'play': {
        const query = args.join(' ');
        if (!query) return message.channel.send('Usage: `,play <song name>`');

        const voiceChannel = message.member?.voice?.channel;
        if (!voiceChannel) return message.channel.send('Join a voice channel first.');

        if (client.manager.nodes.filter((n) => n.connected).size === 0) {
          return message.channel.send(
            'No Lavalink node is connected — check the console for the node error (likely wrong host/port/password in `.env`).'
          );
        }

        let p = player;
        if (!p) {
          p = client.manager.create({
            guild: message.guild.id,
            voiceChannel: voiceChannel.id,
            textChannel: message.channel.id,
            selfDeafen: true
          });
        }
        if (p.state !== 'CONNECTED') p.connect();

        const res = await client.manager.search(query, message.author); // defaults to ytsearch
        if (res.loadType === 'LOAD_FAILED') {
          return message.channel.send(`Search failed: ${res.exception?.message || 'unknown error'}`);
        }
        if (res.loadType === 'NO_MATCHES') {
          return message.channel.send('No results found.');
        }

        const track = res.tracks[0];
        const wasEmpty = !p.queue.current;
        p.queue.add(track);

        if (wasEmpty && !p.playing && !p.paused) {
          p.play();
        } else {
          message.channel.send(`Queued: **${track.title}** (position ${p.queue.size})`);
        }
        break;
      }

      case 'skip': {
        if (!player || !player.queue.current) return message.channel.send('Nothing is playing.');
        if (player.queue.size === 0) {
          message.channel.send('No more songs in queue — stopping.');
          player.destroy();
        } else {
          const current = player.queue.current;
          player.stop(); // erela.js advances to next queued track automatically
          message.channel.send(`Skipped **${current.title}**.`);
        }
        break;
      }

      case 'stop': {
        if (!player) return message.channel.send('Nothing is playing.');
        player.queue.clear();
        player.destroy();
        message.channel.send('Stopped and left the voice channel.');
        break;
      }

      case 'pause': {
        if (!player || !player.queue.current) return message.channel.send('Nothing is playing.');
        if (player.paused) return message.channel.send('Already paused.');
        player.pause(true);
        message.channel.send('Paused.');
        break;
      }

      case 'resume': {
        if (!player || !player.queue.current) return message.channel.send('Nothing is playing.');
        if (!player.paused) return message.channel.send('Not paused.');
        player.pause(false);
        message.channel.send('Resumed.');
        break;
      }

      case 'queue': {
        if (!player || (!player.queue.current && player.queue.size === 0)) {
          return message.channel.send('Queue is empty.');
        }
        const lines = [];
        if (player.queue.current) lines.push(`**Now playing:** ${player.queue.current.title}`);
        player.queue.forEach((t, i) => lines.push(`${i + 1}. ${t.title}`));
        message.channel.send(lines.join('\n'));
        break;
      }
    }
  } catch (err) {
    console.error(`[Command error] ,${cmd}`, err);
    message.channel.send(`Command errored: ${err.message}`).catch(() => {});
  }
});

client.login(CONFIG.token);