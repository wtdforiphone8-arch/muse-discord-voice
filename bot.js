const fs = require('fs');
const path = require('path');
const http = require('http');
const { Client, GatewayIntentBits } = require('discord.js');
const { joinVoiceChannel, createAudioPlayer, createAudioResource, AudioPlayerStatus, VoiceConnectionStatus, EndBehaviorType, entersState } = require('@discordjs/voice');
const { spawn } = require('child_process');
const ffmpegPath = require('ffmpeg-static');

// Configuration via environment variables (see .env.example).
const GUILD_ID = process.env.GUILD_ID || '';
const USER_ID = process.env.USER_ID || '';
const VOICE_TEXT_ID = process.env.VOICE_TEXT_CHANNEL_ID || '';
const BRIDGE_HOST = process.env.BRIDGE_HOST || '127.0.0.1';
const BRIDGE_PORT = parseInt(process.env.BRIDGE_PORT || '8791', 10);
const DIR = __dirname;
const token = process.env.DISCORD_TOKEN || '';
const bridgeKey = process.env.BRIDGE_KEY || '';
if (!token || !GUILD_ID || !USER_ID) {
  console.error('Missing required env: DISCORD_TOKEN, GUILD_ID, USER_ID (see .env.example)');
  process.exit(1);
}

function log(){ console.log(new Date().toISOString(), Array.prototype.slice.call(arguments).join(' ')); }

const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates] });
let connection = null, player = null, joinedChannelId = null, listeningOn = null, greetedOnce = false, playingSay = false;
let voiceTextChannel = null;

async function getVoiceTextChannel(){
  if (voiceTextChannel) return voiceTextChannel;
  try { voiceTextChannel = await client.channels.fetch(VOICE_TEXT_ID); } catch(e){ log('TEXTCH_ERR', e.message); }
  return voiceTextChannel;
}

function asrRequest(wavBuf){
  return new Promise(function(resolve, reject){
    const body = JSON.stringify({ wav_b64: wavBuf.toString('base64') });
    const req = http.request({ host: BRIDGE_HOST, port: BRIDGE_PORT, path: '/speech/asr', method: 'POST',
      headers: { 'X-Bridge-Key': bridgeKey, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      timeout: 120000 }, function(res){
      let data = '';
      res.on('data', function(c){ data += c; });
      res.on('end', function(){
        try { resolve(JSON.parse(data)); } catch(e){ reject(new Error('asr bad json: ' + data.slice(0, 120))); }
      });
    });
    req.on('error', reject);
    req.on('timeout', function(){ req.destroy(new Error('asr timeout')); });
    req.write(body); req.end();
  });
}

function bridgePost(pathname, obj, timeoutMs){
  return new Promise(function(resolve, reject){
    const body = JSON.stringify(obj);
    const req = http.request({ host: BRIDGE_HOST, port: BRIDGE_PORT, path: pathname, method: 'POST',
      headers: { 'X-Bridge-Key': bridgeKey, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      timeout: timeoutMs || 30000 }, function(res){
      let data = '';
      res.on('data', function(c){ data += c; });
      res.on('end', function(){
        try { resolve(JSON.parse(data)); } catch(e){ resolve({ raw: data.slice(0, 120) }); }
      });
    });
    req.on('error', reject);
    req.on('timeout', function(){ req.destroy(new Error('bridge timeout')); });
    req.write(body); req.end();
  });
}

const asrQueue = [];
let asrBusy = false;
function enqueueUtterance(fname){ asrQueue.push(fname); processAsrQueue(); }
async function processAsrQueue(){
  if (asrBusy) return; asrBusy = true;
  while (asrQueue.length){
    const fname = asrQueue.shift();
    try {
      const st = fs.statSync(fname);
      if (st.size < 20000) { log('SKIP_SHORT', fname, st.size); continue; }
      const wav = fs.readFileSync(fname);
      const r = await asrRequest(wav);
      const text = (r && r.text ? String(r.text) : '').trim();
      if (!text) { log('ASR_EMPTY', fname); continue; }
      log('TRANSCRIPT', text);
      try { fs.appendFileSync(path.join(DIR, 'transcripts.jsonl'), JSON.stringify({ ts: new Date().toISOString(), text: text }) + '\n'); } catch(e){}
      // Fast path: inject the transcript straight into the bridge inbox
      // so the wake hook fires without waiting for the Discord poll.
      // The Discord post below stays as the human-visible record; the
      // bridge suppresses its poll copy (dedupe via "direct" marker).
      bridgePost('/voice/transcript', { text: text }).then(function(r){ log('DIRECT_OK', JSON.stringify(r).slice(0, 80)); }).catch(function(e){ log('DIRECT_ERR', e.message); });
      maybePlayFiller();
      const ch = await getVoiceTextChannel();
      if (ch) { try { await ch.send('🎤 ' + text); } catch(e){ log('TEXT_SEND_ERR', e.message); } }
    } catch(e){ log('ASR_ERR', fname, e.message); }
  }
  asrBusy = false;
}

async function playGreeting(){
  try {
    let gfile = path.join(DIR, 'greeting.wav');
    const gdir = path.join(DIR, 'greetings');
    if (fs.existsSync(gdir)) {
      const files = fs.readdirSync(gdir).filter(function(f){ return f.endsWith('.wav'); });
      if (files.length) gfile = path.join(gdir, files[Math.floor(Math.random() * files.length)]);
    }
    const res = createAudioResource(gfile);
    player.play(res);
    await entersState(player, AudioPlayerStatus.Playing, 10000).catch(function(){});
    log('PLAYING_GREETING');
    await entersState(player, AudioPlayerStatus.Idle, 90000).catch(function(){});
    log('GREETING_DONE');
  } catch(e){ log('PLAY_ERR', e.message); }
}

let lastFillerAt = 0;
function maybePlayFiller(){
  try {
    if (!player || !connection || playingSay) return;
    if (player.state.status !== AudioPlayerStatus.Idle) return;
    const now = Date.now();
    if (now - lastFillerAt < 20000) return;
    const qdir = path.join(DIR, 'say-queue');
    if (fs.existsSync(qdir) && fs.readdirSync(qdir).some(function(f){ return f.endsWith('.wav'); })) return;
    const fdir = path.join(DIR, 'fillers');
    if (!fs.existsSync(fdir)) return;
    const files = fs.readdirSync(fdir).filter(function(f){ return f.endsWith('.wav'); });
    if (!files.length) return;
    lastFillerAt = now;
    const pick = path.join(fdir, files[Math.floor(Math.random() * files.length)]);
    playingSay = true;
    player.play(createAudioResource(pick));
    log('FILLER_PLAYING', pick);
    entersState(player, AudioPlayerStatus.Idle, 30000).catch(function(){}).then(function(){
      playingSay = false; log('FILLER_DONE', pick);
    });
  } catch(e){ playingSay = false; log('FILLER_ERR', e.message); }
}

const recordingUsers = new Set();
function startListening(){
  if (listeningOn === connection) return; listeningOn = connection;
  const receiver = connection.receiver;
  const { OpusEncoder } = require('@discordjs/opus');
  receiver.speaking.on('start', function(userId){
    if (userId !== USER_ID) return;
    if (player && player.state.status !== AudioPlayerStatus.Idle) return;
    if (recordingUsers.has(userId)) return;
    recordingUsers.add(userId);
    const stamp = Date.now();
    const fname = path.join(DIR, 'nutter-' + stamp + '.wav');
    const opusStream = receiver.subscribe(userId, { end: { behavior: EndBehaviorType.AfterSilence, duration: 1200 } });
    const enc = new OpusEncoder(48000, 2);
    const ff = spawn(ffmpegPath, ['-f','s16le','-ar','48000','-ac','2','-i','pipe:0','-ar','16000','-ac','1','-y', fname]);
    let bytes = 0, frames = 0, decErr = 0;
    opusStream.on('data', function(buf){
      bytes += buf.length; frames++;
      try { ff.stdin.write(enc.decode(buf)); } catch(e){ decErr++; }
    });
    opusStream.on('end', function(){
      recordingUsers.delete(userId);
      try { ff.stdin.end(); } catch(e){}
      log('NUTTER', fname, 'opusBytes=' + bytes, 'frames=' + frames, 'decErr=' + decErr);
    });
    opusStream.on('error', function(e){ recordingUsers.delete(userId); log('RX_ERR', e.message); });
    ff.on('close', function(){ log('NUTTER_SAVED', fname); enqueueUtterance(fname); });
  });
  log('LISTENING_NATIVE');
}

async function joinTo(channel){
  if (connection && joinedChannelId === channel.id) return;
  if (connection) { try { connection.destroy(); } catch(e){} connection = null; }
  connection = joinVoiceChannel({ channelId: channel.id, guildId: channel.guild.id, adapterCreator: channel.guild.voiceAdapterCreator, selfDeaf: false });
  joinedChannelId = channel.id;
  player = createAudioPlayer();
  connection.subscribe(player);
  try { await entersState(connection, VoiceConnectionStatus.Ready, 20000); log('JOINED', channel.name); }
  catch(e){ log('JOIN_ERR', e.message); }
  startListening();
  if (!greetedOnce) { greetedOnce = true; await new Promise(function(r){ setTimeout(r, 1200); }); playGreeting(); }
}

client.once('ready', async function(){
  log('READY', client.user.tag);
  const guild = await client.guilds.fetch(GUILD_ID).catch(function(){ return null; });
  if (!guild) { log('NO_GUILD'); return; }
  const state = guild.voiceStates.cache.get(USER_ID);
  if (state && state.channel) { joinTo(state.channel); } else { log('USER_NOT_IN_VC'); }
});

client.on('voiceStateUpdate', function(oldS, newS){
  if (newS.id !== USER_ID) return;
  if (newS.channel) { joinTo(newS.channel); }
});

client.login(token);

async function playSayFile(fname){
  if (playingSay || !player) return;
  playingSay = true;
  try {
    const res = createAudioResource(fname);
    player.play(res);
    log('SAY_PLAYING', fname);
    await entersState(player, AudioPlayerStatus.Idle, 180000).catch(function(){});
    log('SAY_DONE', fname);
  } catch(e){ log('SAY_ERR', e.message); }
  playingSay = false;
  try { fs.unlinkSync(fname); } catch(e){}
}
setInterval(function(){
  try {
    const qdir = path.join(DIR, 'say-queue');
    if (!fs.existsSync(qdir)) return;
    const q = fs.readdirSync(qdir).filter(function(f){ return f.endsWith('.wav'); }).sort();
    if (q.length && player && connection && !playingSay) { playSayFile(path.join(qdir, q[0])); }
  } catch(e){}
}, 2000);
