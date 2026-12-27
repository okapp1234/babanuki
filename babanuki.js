(() => {
  'use strict';

  const PEER_PREFIX = 'minna-babanuki-v1-';
  const HOST_KEY = 'babanuki-host';
  const CHILD_KEY = 'babanuki-child';
  const ID_KEY = 'babanuki-id';
  const NAME_KEY = 'babanuki-name';
  const HOST_ID = 'host';   // 参加者IDは32桁の16進数なので重ならない
  const PING_MS = 5000;
  const TIMEOUT_MS = 16000;
  const CPU_MS = 2400;      // CPUがカードを選ぶまでの時間
  const OFF_MS = 20000;     // 切断した人の復帰を待つ時間。過ぎたら自動で引く
  const REVEAL_MS = 2000;
  const MAX_PLAYERS = 10;
  const NAME_MAX = 12;
  const LOG_SIZE = 30;
  const JOKER = 52;         // カードは 0〜51（スート×13＋数字）とジョーカー
  const SUITS = ['♠', '♥', '♦', '♣'];
  const FACES = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
  const ANIMALS = ['パンダ', 'キツネ', 'タヌキ', 'ネコ', 'イヌ', 'ウサギ', 'クマ', 'ペンギン', 'フクロウ', 'カエル', 'リス', 'ゾウ', 'キリン', 'ライオン', 'トラ', 'イルカ', 'クジラ', 'カメ', 'コアラ', 'ラッコ'];

  const $ = (id) => document.getElementById(id);

  /* ---------- 共通 ---------- */
  function load(storage, key) {
    try { return JSON.parse(storage.getItem(key)); } catch (e) { return null; }
  }
  function save(storage, key, value) {
    try { storage.setItem(key, JSON.stringify(value)); } catch (e) { /* 保存不可でも続行 */ }
  }
  function drop(storage, key) {
    try { storage.removeItem(key); } catch (e) { /* 何もしない */ }
  }

  // 偏りのない 0〜max-1 の乱数
  function randomInt(max) {
    const limit = Math.floor(0x100000000 / max) * max;
    const buf = new Uint32Array(1);
    do { crypto.getRandomValues(buf); } while (buf[0] >= limit);
    return buf[0] % max;
  }
  function shuffle(list) {
    for (let i = list.length - 1; i > 0; i--) {
      const j = randomInt(i + 1);
      [list[i], list[j]] = [list[j], list[i]];
    }
    return list;
  }
  const newCode = () => String(randomInt(1000000)).padStart(6, '0');

  function show(name) {
    if (!$('view-' + name).hidden) return;
    ['home', 'room', 'game'].forEach((v) => { $('view-' + v).hidden = v !== name; });
    window.scrollTo(0, 0);
  }
  function net(message) {
    $('net').textContent = message || '';
    $('net').hidden = !message;
  }
  // 入力された文字列は必ず textContent で表示する
  function el(tag, className, ...children) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    node.append(...children);
    return node;
  }
  function fillList(list, rows) {
    list.replaceChildren(...rows.map(([left, right, cls]) =>
      el('li', cls, el('span', '', left), ...(right ? [el('span', '', right)] : []))));
  }

  function send(conn, message) {
    if (conn && conn.open) {
      try { conn.send(message); } catch (e) { /* 切断処理に任せる */ }
    }
  }

  let wakeLock = null;
  async function keepAwake() {
    if (!('wakeLock' in navigator) || document.hidden || (wakeLock && !wakeLock.released)) return;
    try { wakeLock = await navigator.wakeLock.request('screen'); } catch (e) { /* 非対応・拒否 */ }
  }

  /* ---------- 親：部屋 ---------- */
  let host = null;          // { code, players: { ID: { name, cpu, left } }, game }
  let hostPeer = null;
  const links = new Map();  // 参加者ID -> { conn, seen }
  let publishTimer = null;
  let autoTimer = null;
  let autoKey = '';

  const saveHost = () => save(sessionStorage, HOST_KEY, host);
  const playing = () => !!(host && host.game && !host.game.over);
  const isOn = (id) => id === HOST_ID || links.has(id) || !!(host.players[id] && host.players[id].cpu);

  function cleanName(name) {
    return typeof name === 'string' ? [...name.replace(/\s+/g, ' ').trim()].slice(0, NAME_MAX).join('') : '';
  }
  // 部屋の中で重複しない名前にする
  function uniqueName(wanted, selfId) {
    const used = new Set(Object.keys(host.players).filter((id) => id !== selfId).map((id) => host.players[id].name));
    if (!wanted) {
      const free = ANIMALS.filter((a) => !used.has(a));
      wanted = free.length ? free[randomInt(free.length)] : ANIMALS[0];
    }
    let name = wanted;
    for (let n = 2; used.has(name); n++) name = wanted + n;
    return name;
  }

  // つながっていない人を、ゲーム中の席を除いて名簿から外す
  function dropOffline() {
    Object.keys(host.players).forEach((id) => {
      if (!isOn(id) && !(playing() && host.game.seats.includes(id))) delete host.players[id];
    });
  }

  function openHost(isNew) {
    if (hostPeer) hostPeer.destroy();
    net('接続を準備しています…');
    const peer = new Peer(PEER_PREFIX + host.code);
    hostPeer = peer;

    peer.on('open', () => { if (peer === hostPeer) { net(''); isNew = false; publish(); } });
    peer.on('connection', acceptChild);
    peer.on('disconnected', () => {
      if (peer !== hostPeer || peer.destroyed) return;
      net('通信が切れました。再接続しています…');
      setTimeout(() => {
        if (peer === hostPeer && !peer.destroyed && peer.disconnected) peer.reconnect();
      }, 2000);
    });
    peer.on('error', (err) => {
      if (peer !== hostPeer) return;
      if (err.type === 'unavailable-id' && isNew) {
        host.code = newCode();
        publish();
        openHost(true);
      } else if (peer.destroyed || err.type === 'unavailable-id') {
        // 再読み込み直後は、同じコードがしばらく使用中扱いになる
        net('同じコードで再接続しています…');
        setTimeout(() => { if (peer === hostPeer && host) openHost(isNew); }, 4000);
      }
    });
  }

  function acceptChild(conn) {
    let id = null;
    conn.on('data', (msg) => {
      if (!host || !msg || typeof msg !== 'object') return;
      if (msg.t === 'join') {
        if (id || typeof msg.id !== 'string' || !/^[0-9a-f]{32}$/.test(msg.id)) return;
        if (!host.players[msg.id]) {
          dropOffline();
          if (Object.keys(host.players).length >= MAX_PLAYERS) {
            send(conn, { t: 'full' });
            setTimeout(() => conn.close(), 500);
            return;
          }
        }
        id = msg.id;
        const old = links.get(id);
        links.set(id, { conn, seen: Date.now() });
        if (old && old.conn !== conn) {
          send(old.conn, { t: 'replaced' });
          setTimeout(() => old.conn.close(), 500);
        }
        const wanted = cleanName(msg.name);
        const player = host.players[id];
        if (!player) host.players[id] = { name: uniqueName(wanted, id) };
        else {
          player.left = false;
          if (wanted && !playing()) player.name = uniqueName(wanted, id);
        }
        publish();
        return;
      }
      const link = id && links.get(id);
      if (!link || link.conn !== conn) return;
      link.seen = Date.now();
      if (msg.t === 'ping') send(conn, { t: 'pong' });
      else if (msg.t === 'leave') {
        links.delete(id);
        if (host.players[id]) host.players[id].left = true;
        dropOffline();
        publish();
        conn.close();
      } else act(id, msg);
    });
    conn.on('close', () => {
      const link = id && links.get(id);
      if (link && link.conn === conn) { links.delete(id); publish(); }
    });
    conn.on('error', () => conn.close());
  }

  function closeRoom() {
    if (!confirm('部屋を閉じると、参加者全員の接続が切れます。閉じますか？')) return;
    links.forEach((link) => send(link.conn, { t: 'closed' }));
    const peer = hostPeer;
    hostPeer = null;
    host = null;
    links.clear();
    clearTimeout(autoTimer);
    autoKey = '';
    drop(sessionStorage, HOST_KEY);
    setTimeout(() => { if (peer) peer.destroy(); }, 500);
    net('');
    resetScreen();
    show('home');
  }

  /* ---------- 親：ゲームの進行 ---------- */
  const rankOf = (card) => (card === JOKER ? -1 : card % 13);
  const cardName = (card) => (card === JOKER ? 'ババ' : FACES[rankOf(card)]);

  function nextSeat(g, from) {
    for (let n = 1; n < g.seats.length; n++) {
      const i = (from + n) % g.seats.length;
      if (g.hands[g.seats[i]].length) return i;
    }
    return from;
  }
  const addLog = (g, text) => { g.log.unshift(text); g.log.length = Math.min(g.log.length, LOG_SIZE); };
  function finishIfEmpty(g, id) {
    if (g.hands[id].length || g.ranks.includes(id)) return;
    g.ranks.push(id);
    addLog(g, `${g.names[id]}さんが${g.ranks.length}位であがり`);
  }

  function startGame() {
    if (!host || playing()) return;
    host.game = null;
    dropOffline();
    const seats = shuffle(Object.keys(host.players));
    if (seats.length < 2) { publish(); return; }
    const g = {
      round: Date.now(), turn: 1, seats, names: {}, hands: {}, ranks: [],
      current: 0, aim: null, last: null, log: [], pile: 0, over: false,
      shuffleUsed: [], shuffleEvent: 0, shuffleResult: ''
    };
    seats.forEach((id) => { g.names[id] = host.players[id].name; g.hands[id] = []; });
    shuffle(Array.from({ length: 53 }, (_, i) => i)).forEach((card, i) => g.hands[seats[i % seats.length]].push(card));
    // 最初からそろっているカードを捨てる
    seats.forEach((id) => {
      const rest = [];
      g.hands[id].forEach((card) => {
        const k = rest.findIndex((c) => c !== JOKER && rankOf(c) === rankOf(card));
        if (k < 0) rest.push(card);
        else { rest.splice(k, 1); g.pile += 2; }
      });
      g.hands[id] = rest;
    });
    addLog(g, 'カードを配り、そろったカードを捨てました');
    seats.forEach((id) => finishIfEmpty(g, id));
    if (!g.hands[seats[0]].length) g.current = nextSeat(g, 0);
    host.game = g;
    settle(g);
    publish();
  }

  // 残り1人になったら終了
  function settle(g) {
    const rest = g.seats.filter((id) => g.hands[id].length);
    if (rest.length > 1) return;
    g.over = true;
    rest.forEach((id) => { g.ranks.push(id); addLog(g, `${g.names[id]}さんにババが残りました`); });
  }

  function drawCard(i) {
    const g = host.game;
    const to = g.seats[g.current];
    const from = g.seats[nextSeat(g, g.current)];
    const mine = g.hands[to];
    const [card] = g.hands[from].splice(i, 1);
    const k = mine.findIndex((c) => card !== JOKER && rankOf(c) === rankOf(card));
    let mate = null;
    if (k >= 0) { [mate] = mine.splice(k, 1); g.pile += 2; }
    else mine.splice(randomInt(mine.length + 1), 0, card); // 引いた位置を悟られないように混ぜる
    g.last = { turn: g.turn, from, to, card, mate };
    addLog(g, `${g.names[to]}さんが${g.names[from]}さんから引いて、` + (mate === null ? 'そろわず' : `${cardName(card)}がそろった`));
    finishIfEmpty(g, from);
    finishIfEmpty(g, to);
    settle(g);
    g.aim = null;
    g.turn++;
    if (!g.over) g.current = nextSeat(g, g.current);
    publish();
  }

  // 参加者（親自身も含む）の操作。順番や枚数は必ず親が確かめる
  function act(id, msg) {
    const g = host.game;
    if (!playing() || msg.round !== g.round || !g.seats.includes(id)) { publish(); return; }
    const target = g.seats[nextSeat(g, g.current)];
    if (msg.t === 'special-shuffle') {
      if (!host.shuffleOption || g.over || g.ranks.includes(id) || (g.shuffleUsed || []).includes(id)) return;
      const active = g.seats.filter((p) => g.hands[p].length > 0 && !g.ranks.includes(p));
      if (active.length < 2) return;
      const roll = randomInt(6);
      const right = roll < 3;
      const steps = (roll % 3) + 1;
      const direction = right ? 1 : -1;
      const label = `${right ? '右' : '左'}に${steps}`;
      const oldHands = new Map(active.map((p) => [p, g.hands[p]]));
      const offset = ((direction * steps) % active.length + active.length) % active.length;
      active.forEach((p, i) => {
        const destination = active[(i + offset) % active.length];
        g.hands[destination] = oldHands.get(p);
      });
      g.shuffleUsed = g.shuffleUsed || [];
      g.shuffleUsed.push(id);
      g.shuffleEvent = (g.shuffleEvent || 0) + 1;
      g.shuffleResult = label;
      g.aim = null;
      g.turn++;
      addLog(g, `スペシャルシャッフル発動！ サイコロ：${label}`);
      publish();
      return;
    }
    if (msg.t === 'mix') {
      if (id === target && g.aim !== null) return;
      shuffle(g.hands[id]);
      publish();
      return;
    }
    // 番号が古い要求は、通信のやり直しなどによる重複なので無視する
    const valid = msg.turn === g.turn && id === g.seats[g.current]
      && Number.isInteger(msg.i) && msg.i >= 0 && msg.i < g.hands[target].length;
    if (valid && msg.t === 'draw') drawCard(msg.i);
    else {
      if (valid && msg.t === 'aim') g.aim = msg.i;
      publish();
    }
  }

  // CPU・退出した人・切断したままの人の番を進める
  function scheduleAuto() {
    const g = host.game;
    let key = '';
    let delay = CPU_MS;
    if (playing()) {
      const isBot = (id) => { const p = host.players[id]; return !p || !!p.cpu || !!p.left; };
      const id = g.seats[g.current];
      const bot = isBot(id);
      if (bot || (!isOn(id) && hostPeer && hostPeer.open)) key = `${g.round}:${g.turn}:${bot}`;
      if (!bot) delay = OFF_MS;
      else if (g.seats.every((s) => isBot(s) || !g.hands[s].length)) delay = 700; // 見ている人だけなら早く進める
    }
    if (key === autoKey) return;
    autoKey = key;
    clearTimeout(autoTimer);
    if (!key) return;
    autoTimer = setTimeout(() => {
      const i = randomInt(g.hands[g.seats[nextSeat(g, g.current)]].length);
      const turn = g.turn;
      g.aim = i;
      publish();
      autoTimer = setTimeout(() => { if (g.turn === turn) drawCard(i); }, 800);
    }, delay);
  }

  // 1人分の画面の内容。他人の手札とIDは絶対に含めない
  function viewFor(id) {
    const g = host.game;
    if (!g) {
      return {
        t: 'state', phase: 'room',
        players: Object.keys(host.players).map((p) => ({ name: host.players[p].name, me: p === id, on: isOn(p), cpu: !!host.players[p].cpu }))
      };
    }
    const target = g.over ? null : g.seats[nextSeat(g, g.current)];
    const last = g.last && {
      turn: g.last.turn,
      from: g.names[g.last.from],
      to: g.names[g.last.to],
      role: id === g.last.to ? 'to' : id === g.last.from ? 'from' : ''
    };
    if (last && last.role) { last.card = g.last.card; last.mate = g.last.mate; }
    return {
      t: 'state', phase: g.over ? 'end' : 'play', round: g.round, turn: g.turn,
      players: g.seats.map((p, i) => ({
        name: g.names[p], me: p === id, count: g.hands[p].length, rank: g.ranks.indexOf(p) + 1,
        now: !g.over && i === g.current, target: p === target, on: isOn(p),
        cpu: !!(host.players[p] && host.players[p].cpu)
      })),
      hand: g.hands[id] || null, aim: g.aim, last, log: g.log, pile: g.pile,
      shuffleEnabled: !!host.shuffleOption,
      shuffleAvailable: !!host.shuffleOption && !g.over && !g.ranks.includes(id) && !(g.shuffleUsed || []).includes(id),
      shuffleEvent: g.shuffleEvent || 0, shuffleResult: g.shuffleResult || '' 
    };
  }

  // 変更が重なったときはまとめて配信する
  function publish() {
    if (publishTimer) return;
    publishTimer = setTimeout(() => {
      publishTimer = null;
      if (!host) return;
      saveHost();
      links.forEach((link, id) => send(link.conn, viewFor(id)));
      // 自分の画面も、参加者に送るものと同じ内容で描く
      receiveState(JSON.parse(JSON.stringify(viewFor(HOST_ID))));
      scheduleAuto();
    }, 60);
  }

  /* ---------- 親：招待 ---------- */
  const joinUrl = () => location.href.split('#')[0] + '#' + host.code;

  let qrUrl = '';
  function renderQr() {
    const url = joinUrl();
    if (url === qrUrl || typeof qrcode === 'undefined') return;
    const qr = qrcode(0, 'M');
    qr.addData(url);
    qr.make();
    const cell = 8;
    const margin = 4; // 読み取りに必要な余白（4マス）
    const count = qr.getModuleCount();
    const canvas = $('qr');
    canvas.width = canvas.height = (count + margin * 2) * cell;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#000';
    for (let y = 0; y < count; y++) {
      for (let x = 0; x < count; x++) {
        if (qr.isDark(y, x)) ctx.fillRect((x + margin) * cell, (y + margin) * cell, cell, cell);
      }
    }
    qrUrl = url;
    canvas.hidden = $('qr-note').hidden = false;
  }

  async function copyLink() {
    const url = joinUrl();
    try {
      await navigator.clipboard.writeText(url);
      $('copy').textContent = 'コピーしました';
      setTimeout(() => { $('copy').textContent = '参加用リンクをコピー'; }, 2000);
    } catch (e) {
      prompt('このリンクをコピーしてください', url);
    }
  }

  async function share() {
    try {
      await navigator.share({ title: 'みんなでババ抜き', text: `接続コード：${host.code}`, url: joinUrl() });
    } catch (e) { /* キャンセル時は何もしない */ }
  }

  /* ---------- 子 ---------- */
  let child = null; // { id, code, name, conn, seen }
  let childPeer = null;
  let retryTimer = null;

  function myId() {
    let id = load(localStorage, ID_KEY);
    if (typeof id !== 'string' || !/^[0-9a-f]{32}$/.test(id)) {
      id = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
      save(localStorage, ID_KEY, id);
    }
    return id;
  }

  function join(code, name) {
    child = { id: myId(), code, name, conn: null, seen: 0 };
    save(sessionStorage, CHILD_KEY, { code, name });
    resetScreen();
    setRole(false);
    fillList($('room-players'), [['接続すると表示されます', '', 'empty']]);
    $('room-count').textContent = '';
    $('room-msg').textContent = `部屋 ${code} につないでいます`;
    show('room');
    keepAwake();
    connectChild();
  }

  function retry(message) {
    if (!child) return;
    net(message);
    clearTimeout(retryTimer);
    retryTimer = setTimeout(connectChild, 3000);
  }

  function connectChild() {
    if (!child) return;
    clearTimeout(retryTimer);
    if (childPeer) { const old = childPeer; childPeer = null; old.destroy(); }
    child.conn = null;
    render();
    net('接続しています…');
    const peer = new Peer();
    childPeer = peer;
    const current = () => child && peer === childPeer;
    // 応答がないまま止まった場合のやり直し
    retryTimer = setTimeout(() => { if (current()) connectChild(); }, 15000);

    peer.on('open', () => {
      if (!current() || child.conn) return;
      const conn = peer.connect(PEER_PREFIX + child.code, { reliable: true });
      child.conn = conn;
      conn.on('open', () => {
        if (!current()) return;
        clearTimeout(retryTimer);
        child.seen = Date.now();
        net('');
        send(conn, { t: 'join', id: child.id, name: child.name });
      });
      conn.on('data', (msg) => { if (current()) receive(msg); });
      conn.on('close', () => {
        if (!current()) return;
        render();
        retry('親との接続が切れました。再接続しています…');
      });
    });
    peer.on('error', (err) => {
      if (!current()) return;
      // 接続成立後の中継サーバー側エラーは、直接通信に影響しない
      if (child.conn && child.conn.open) return;
      retry(err.type === 'peer-unavailable'
        ? 'この接続コードの部屋が見つかりません。探し直しています…'
        : '接続できませんでした。やり直しています…');
    });
  }

  function receive(msg) {
    if (!msg || typeof msg !== 'object') return;
    child.seen = Date.now();
    if (msg.t === 'state') receiveState(msg);
    else if (msg.t === 'closed') leave('親が部屋を閉じました。');
    else if (msg.t === 'full') leave(`この部屋は満員です（${MAX_PLAYERS}人まで）。`);
    else if (msg.t === 'replaced') leave('別の画面で参加したため、この画面の接続を終了しました。');
  }

  function leave(message) {
    if (child) send(child.conn, { t: 'leave' });
    child = null;
    clearTimeout(retryTimer);
    const peer = childPeer;
    childPeer = null;
    setTimeout(() => { if (peer) peer.destroy(); }, 300);
    drop(sessionStorage, CHILD_KEY);
    net(message || '');
    resetScreen();
    show('home');
  }

  /* ---------- 画面（親子共通） ---------- */
  let state = null;       // 親から届いた最新の内容
  let shownTurn = null;   // 演出済みの番号
  let sent = false;       // 引く要求の結果待ち
  let revealTimer = null;

  function resetScreen() {
    state = null;
    shownTurn = null;
    sent = false;
    clearTimeout(revealTimer);
    $('reveal').hidden = true;
    $('shuffle-cutin').hidden = true;
    $('shuffle-cutin').classList.remove('active');
    clearTimeout(shuffleCutinTimer);
    $('target').dataset.key = '';
    $('hand').dataset.key = '';
  }

  function setRole(isHost) {
    document.querySelectorAll('[data-host]').forEach((n) => { n.hidden = !isHost; });
    document.querySelectorAll('.js-exit').forEach((n) => { n.textContent = isHost ? '部屋を閉じる' : '退出する'; });
  }

  // 自分の操作を親へ伝える
  function request(msg) {
    if (!state) return;
    const full = { ...msg, round: state.round, turn: state.turn };
    if (host) act(HOST_ID, full);
    else if (child) send(child.conn, full);
  }

  function cardFace(card) {
    if (card === JOKER) return el('div', 'tr joker', 'ババ', el('small', '', 'JOKER'));
    const suit = Math.floor(card / 13);
    // U+FE0E：スマートフォンで絵文字に置き換わるのを防ぐ
    return el('div', 'tr' + (suit === 1 || suit === 2 ? ' red' : ''), FACES[rankOf(card)], el('small', '', SUITS[suit] + '\uFE0E'));
  }

  function receiveState(next) {
    const before = state;
    state = next;
    sent = false;
    const last = next.last;
    const key = next.round ? `${next.round}:${last ? last.turn : 0}` : '';
    if (before && key && key !== shownTurn && last && last.role) reveal(last);
    if (before && next.shuffleEvent && next.shuffleEvent !== before.shuffleEvent) showShuffleCutin(next.shuffleResult);
    shownTurn = key;
    const me = next.players.find((p) => p.me);
    const was = before && before.round === next.round && before.players.find((p) => p.me);
    render();
    if (me && was && me.rank && !was.rank && me.rank < next.players.length) celebrate();
  }

  let shuffleCutinTimer = null;
  function showShuffleCutin(result) {
    $('shuffle-result').textContent = result ? `サイコロの目：${result}` : '';
    const node = $('shuffle-cutin');
    node.hidden = false;
    node.classList.remove('active');
    void node.offsetWidth;
    node.classList.add('active');
    clearTimeout(shuffleCutinTimer);
    shuffleCutinTimer = setTimeout(() => {
      node.hidden = true;
      node.classList.remove('active');
    }, 2600);
    if (navigator.vibrate) navigator.vibrate([70, 40, 120]);
  }

  function reveal(last) {
    const name = cardName(last.card);
    let text;
    if (last.role === 'to') {
      if (last.mate !== null) text = `${name}がそろった！`;
      else text = last.card === JOKER ? 'ババを引いてしまった…' : `${name}はそろわなかった`;
    } else {
      text = last.card === JOKER ? `ババが${last.to}さんに移った！` : `${last.to}さんに${name}を引かれた`;
    }
    const cards = [cardFace(last.card)];
    if (last.role === 'to' && last.mate !== null) cards.push(cardFace(last.mate));
    $('reveal-cards').replaceChildren(...cards);
    $('reveal-text').textContent = text;
    $('reveal').hidden = false;
    clearTimeout(revealTimer);
    revealTimer = setTimeout(() => { $('reveal').hidden = true; }, REVEAL_MS);
  }

  function render() {
    if (!state) return;
    if (state.phase === 'room') renderRoom();
    else renderGame();
  }

  function renderRoom() {
    const people = state.players;
    if (host) {
      const cpus = people.filter((p) => p.cpu).length;
      $('host-code').textContent = host.code;
      renderQr();
      $('cpu-add').disabled = people.length >= MAX_PLAYERS;
      $('cpu-del').disabled = !cpus;
      $('start').disabled = people.filter((p) => p.on).length < 2;
    }
    $('room-count').textContent = `${people.length} / ${MAX_PLAYERS}人`;
    fillList($('room-players'), people.map((p) =>
      [p.name, p.cpu ? 'CPU' : !p.on ? '切断中' : p.me ? 'あなた' : '', p.me ? 'me' : p.on ? '' : 'off']));
    $('room-msg').textContent = !host ? '親が始めるのを待っています' : people.length < 2 ? '2人以上で始められます' : '';
    show('room');
  }

  function renderGame() {
    const s = state;
    const online = !!host || !!(child && child.conn && child.conn.open);
    const me = s.players.find((p) => p.me);
    const now = s.players.find((p) => p.now);
    const target = s.players.find((p) => p.target);
    const end = s.phase === 'end';
    const myTurn = !end && !!(me && me.now);
    const aimed = !end && !!(me && me.target);

    let message;
    if (end) message = !me ? 'ゲームが終わりました' : me.rank === s.players.length ? 'ババが残って負け…' : `${me.rank}位であがり！`;
    else if (myTurn) message = `あなたの番です。${target.name}さんのカードを選んでください`;
    else if (aimed) message = `${now.name}さんが、あなたのカードを選んでいます`;
    else if (!me) message = '観戦中です。次のゲームから参加できます';
    else if (me.rank) message = `${me.rank}位であがり！ 決着を待っています`;
    else message = `${now.name}さんの番です`;
    $('game-msg').textContent = message;

    $('seats').replaceChildren(...s.players.map((p) => {
      const cls = [p.now && 'now', p.target && 'target', !p.count && 'done'].filter(Boolean).join(' ');
      const name = p.name + (p.me ? '（あなた）' : p.on ? '' : '（切断中）');
      return el('li', cls, el('span', p.me ? 'me' : '', name), el('b', '', p.count ? `${p.count}枚` : `${p.rank}位`));
    }));

    // 引かれる側の裏向きカード。自分が引かれる側のときは手札に印を付ける
    $('table').hidden = end || aimed;
    if (!end && !aimed) {
      $('table-title').textContent = myTurn ? `${target.name}さんの手札` : `${now.name}さん → ${target.name}さんの手札`;
      const key = `${s.round}:${s.turn}:${target.count}`;
      if ($('target').dataset.key !== key) {
        $('target').dataset.key = key;
        $('target').replaceChildren(...Array.from({ length: target.count }, (_, i) => {
          const b = el('button', 'tr back');
          b.type = 'button';
          b.setAttribute('aria-label', `左から${i + 1}枚目`);
          b.addEventListener('click', () => pick(i));
          return b;
        }));
      }
      [...$('target').children].forEach((b, i) => {
        b.disabled = !myTurn || !online || sent;
        b.classList.toggle('aim', i === s.aim);
        b.setAttribute('aria-pressed', String(i === s.aim));
      });
      $('draw').hidden = !myTurn;
      $('draw').disabled = !online || sent || s.aim === null;
    }

    $('special-shuffle').hidden = !s.shuffleEnabled || end || !me || !!me.rank || !s.shuffleAvailable;
    $('special-shuffle').disabled = !online;
    $('hand-box').hidden = !s.hand || !s.hand.length;
    if (s.hand) {
      $('hand-count').textContent = `${s.hand.length}枚`;
      const key = s.round + ':' + s.hand.join();
      if ($('hand').dataset.key !== key) {
        $('hand').dataset.key = key;
        $('hand').replaceChildren(...s.hand.map(cardFace));
      }
      [...$('hand').children].forEach((c, i) => c.classList.toggle('aim', aimed && i === s.aim));
      $('shuffle').hidden = end;
      $('shuffle').disabled = !online || s.hand.length < 2 || (aimed && s.aim !== null);
    }

    $('result').hidden = !end;
    if (end) {
      fillList($('ranks'), [...s.players].sort((a, b) => a.rank - b.rank).map((p) =>
        [`${p.rank}位　${p.name}`, p.rank === s.players.length ? 'ババ' : '', (p.me ? 'me ' : '') + (p.rank === s.players.length ? 'lose' : '')]));
    }
    const stuck = !!host && !end && !now.me && !now.cpu;
    $('force').hidden = !stuck;
    if (stuck) $('force').textContent = `進まないとき：${now.name}さんの代わりに引く`;
    $('pile').textContent = `捨て札 ${s.pile}枚`;
    fillList($('log'), s.log.map((text) => [text, '', '']));
    show('game');
  }

  function pick(i) {
    if (!state || state.phase !== 'play' || sent) return;
    state.aim = i;
    renderGame();
    request({ t: 'aim', i });
  }

  function draw() {
    if (!state || sent || !Number.isInteger(state.aim)) return;
    sent = true;
    const i = state.aim;
    const card = $('target').children[i];

    // 選んだカードを大きく中央へ飛ばし、回転させてから結果を反映する
    if (!card || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      renderGame();
      request({ t: 'draw', i });
      return;
    }

    const rect = card.getBoundingClientRect();
    const flight = card.cloneNode(true);
    flight.classList.remove('aim');
    flight.classList.add('draw-flight');
    flight.disabled = true;
    flight.setAttribute('aria-hidden', 'true');
    Object.assign(flight.style, {
      position: 'fixed', left: `${rect.left}px`, top: `${rect.top}px`,
      width: `${rect.width}px`, height: `${rect.height}px`, zIndex: '10001',
      margin: '0', pointerEvents: 'none', transformOrigin: 'center center'
    });

    const flash = document.createElement('div');
    flash.className = 'draw-flash';
    flash.setAttribute('aria-hidden', 'true');
    document.body.append(flash, flight);
    card.style.visibility = 'hidden';
    renderGame();

    const dx = window.innerWidth / 2 - (rect.left + rect.width / 2);
    const dy = window.innerHeight / 2 - (rect.top + rect.height / 2);
    const finish = () => {
      flight.remove();
      flash.remove();
      request({ t: 'draw', i });
    };

    if (typeof flight.animate === 'function') {
      const animation = flight.animate([
        { transform: 'translate3d(0,0,0) scale(1) rotateY(0deg)', filter: 'brightness(1)', boxShadow: '0 2px 5px #0003' },
        { transform: `translate3d(${dx * 0.55}px,${dy * 0.55 - 24}px,0) scale(1.55) rotateY(360deg)`, filter: 'brightness(1.35)', boxShadow: '0 0 28px 8px #f5c84b' },
        { transform: `translate3d(${dx}px,${dy}px,0) scale(1.9) rotateY(720deg)`, filter: 'brightness(1.2)', boxShadow: '0 0 38px 12px #f5c84b' }
      ], { duration: 820, easing: 'cubic-bezier(.18,.78,.22,1)', fill: 'forwards' });
      animation.onfinish = finish;
      animation.oncancel = finish;
    } else {
      setTimeout(finish, 820);
    }
    if (navigator.vibrate) navigator.vibrate([35, 25, 55]);
  }

  function celebrate() {
    const colors = ['#d3263a', '#f4b92f', '#ffffff', '#1f2747', '#17614a'];
    const pieces = Array.from({ length: 70 }, () => {
      const i = document.createElement('i');
      i.style.left = Math.random() * 100 + '%';
      i.style.background = colors[Math.floor(Math.random() * colors.length)];
      i.style.animationDuration = 1.8 + Math.random() * 1.8 + 's';
      i.style.animationDelay = Math.random() * 0.5 + 's';
      i.style.setProperty('--dx', Math.random() * 160 - 80 + 'px');
      i.style.setProperty('--r', Math.random() * 1440 - 720 + 'deg');
      return i;
    });
    $('confetti').replaceChildren(...pieces);
    setTimeout(() => pieces.forEach((p) => p.remove()), 4500);
    if (navigator.vibrate) navigator.vibrate([80, 60, 160]);
  }

  /* ---------- 死活監視 ---------- */
  setInterval(() => {
    const now = Date.now();
    if (host) {
      links.forEach((link, id) => {
        if (now - link.seen > TIMEOUT_MS) { links.delete(id); link.conn.close(); publish(); }
      });
    }
    if (child && child.conn && child.conn.open) {
      if (now - child.seen > TIMEOUT_MS) connectChild();
      else send(child.conn, { t: 'ping' });
    }
  }, PING_MS);

  document.addEventListener('visibilitychange', () => {
    if (document.hidden || (!host && !child)) return;
    keepAwake();
    if (host) {
      // 親が画面を離れていた間の時間切れで、参加者を切らない
      links.forEach((link) => { link.seen = Date.now(); });
    }
    if (child && Date.now() - child.seen > TIMEOUT_MS) connectChild();
  });

  /* ---------- 画面操作 ---------- */
  function readName() {
    const name = cleanName($('name').value);
    save(localStorage, NAME_KEY, name);
    return name;
  }
  function showHost(isNew) {
    resetScreen();
    setRole(true);
    keepAwake();
    publish();
    openHost(isNew);
  }

  $('join-form').addEventListener('submit', (e) => {
    e.preventDefault();
    join($('join-code').value, readName());
  });
  $('create').addEventListener('click', () => {
    if (host) return;
    host = { code: newCode(), players: {}, game: null, shuffleOption: $('shuffle-option').checked };
    host.players[HOST_ID] = { name: uniqueName(readName(), HOST_ID) };
    showHost(true);
  });
  $('cpu-add').addEventListener('click', () => {
    if (!host || host.game || Object.keys(host.players).length >= MAX_PLAYERS) return;
    let n = 1;
    while (host.players['cpu' + n]) n++;
    host.players['cpu' + n] = { name: uniqueName('CPU' + n), cpu: true };
    publish();
  });
  $('cpu-del').addEventListener('click', () => {
    if (!host || host.game) return;
    const id = Object.keys(host.players).filter((p) => host.players[p].cpu).pop();
    if (id) { delete host.players[id]; publish(); }
  });
  $('start').addEventListener('click', startGame);
  $('again').addEventListener('click', startGame);
  $('to-room').addEventListener('click', () => {
    if (!host || playing()) return;
    host.game = null;
    dropOffline();
    publish();
  });
  $('force').addEventListener('click', () => {
    // 表示が古いまま押されたときに、次の人の分を引かない
    if (!playing() || !state || state.turn !== host.game.turn) return;
    const g = host.game;
    drawCard(randomInt(g.hands[g.seats[nextSeat(g, g.current)]].length));
  });
  $('draw').addEventListener('click', draw);
  $('shuffle').addEventListener('click', () => request({ t: 'mix' }));
  $('special-shuffle').addEventListener('click', () => request({ t: 'special-shuffle' }));
  $('copy').addEventListener('click', copyLink);
  $('share').hidden = !navigator.share;
  $('share').addEventListener('click', share);
  document.querySelectorAll('.js-exit').forEach((b) => b.addEventListener('click', () => {
    if (host) closeRoom();
    else if (confirm('退出しますか？')) leave();
  }));

  /* ---------- 起動 ---------- */
  $('name').value = load(localStorage, NAME_KEY) || '';
  if (typeof Peer === 'undefined') {
    show('home');
    net('通信用の部品を読み込めませんでした。通信環境を確認して、開き直してください。');
    document.querySelectorAll('#view-home button').forEach((b) => { b.disabled = true; });
    return;
  }

  const savedHost = load(sessionStorage, HOST_KEY);
  const savedChild = load(sessionStorage, CHILD_KEY);
  const linkCode = /^#(\d{6})$/.test(location.hash) ? location.hash.slice(1) : '';
  $('join-code').value = linkCode;

  if (savedHost) {
    host = savedHost;
    showHost(false);
  } else if (savedChild && (!linkCode || linkCode === savedChild.code)) {
    join(savedChild.code, savedChild.name);
  } else show('home');
})();
