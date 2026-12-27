(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const KEY = 'cliphub.token';
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname); // the hub computer itself
  const agent = navigator.userAgent;
  const platform = /Android/i.test(agent) ? 'android' : /iPhone|iPad/i.test(agent) ? 'ios' : /Windows/i.test(agent) ? 'windows' : 'other';
  const name = local ? 'Dashboard (hub computer)' : platform === 'android' ? 'Android browser' : platform === 'ios' ? 'iPhone browser' : 'Web browser';

  let token = localStorage.getItem(KEY);
  let items = [];
  let me = null;
  let socket = null;
  let lastHeard = 0;
  let toastTimer;
  let timers = [];
  let selected = null; // ids ticked while selecting, null when not selecting
  let shownIds = []; // what is on screen now (all items, or the search matches)
  let found = null; // the hub's search results, which also cover items older than the ones loaded here

  const toast = (text) => {
    $('toast').textContent = text;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => ($('toast').textContent = ''), 2000);
  };

  async function api(method, path, body) {
    const headers = {};
    if (token) headers.Authorization = 'Bearer ' + token;
    if (body) headers['Content-Type'] = 'application/json';
    const res = await fetch(path, { method, headers, body: body && JSON.stringify(body) });
    const data = res.status === 204 ? null : await res.json().catch(() => null);
    if (!res.ok) throw Object.assign(new Error(data?.error?.message || 'The hub did not accept that'), { status: res.status });
    return data;
  }

  // Plain http on a phone has no clipboard API, so fall back to the older copy command.
  function copy(text) {
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
    const area = document.createElement('textarea');
    area.value = text;
    area.readOnly = true;
    area.style.cssText = 'position:fixed;top:0;opacity:0';
    document.body.appendChild(area);
    area.select();
    area.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    area.remove();
    return ok ? Promise.resolve() : Promise.reject(new Error('copy failed'));
  }

  function ago(iso) {
    const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return Math.floor(s / 60) + ' min ago';
    if (s < 86400) return Math.floor(s / 3600) + ' h ago';
    return new Date(iso).toLocaleDateString();
  }

  // Clipboard text is untrusted: it is only ever set as textContent, never as HTML.
  function button(item) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'clip';
    const text = document.createElement('span');
    text.textContent = item.content.slice(0, 2000);
    const meta = document.createElement('small');
    meta.textContent = 'From ' + item.sourceDeviceName + ', ' + ago(item.lastUsedAt);
    b.append(text, meta);
    if (selected) {
      b.setAttribute('role', 'checkbox');
      b.setAttribute('aria-checked', selected.has(item.id));
    }
    b.onclick = () => {
      if (selected) {
        if (!selected.delete(item.id)) selected.add(item.id);
        b.setAttribute('aria-checked', selected.has(item.id));
        return updateBar();
      }
      copy(item.content).then(
        () => {
          toast('Copied');
          api('POST', '/v1/items/' + item.id + '/use').catch(() => {}); // make it the latest everywhere
        },
        () => toast('Could not copy. Long-press the text instead.'),
      );
    };
    return b;
  }

  const chosen = () => shownIds.filter((id) => selected?.has(id));

  function updateBar() {
    const canDelete = me?.mode === 'SYNC' || me?.mode === 'SEND_ONLY';
    if (!canDelete || !items.length) selected = null;
    $('bar').hidden = !canDelete || !items.length;
    $('select').hidden = !!selected;
    for (const id of ['selectAll', 'count', 'delete', 'cancel']) $(id).hidden = !selected;
    const n = chosen().length;
    $('count').textContent = n + ' selected';
    $('delete').disabled = !n;
  }

  function setSelection(next) {
    selected = next;
    updateBar();
    render();
  }

  function render() {
    const query = $('search').value.trim().toLowerCase();
    const shown = query ? (found ?? items.filter((i) => i.content.toLowerCase().includes(query))) : items;
    shownIds = shown.map((i) => i.id);
    updateBar();
    $('latest').hidden = !!query || !items.length;
    $('latest').replaceChildren(...(items.length ? [button(items[0])] : []));
    $('list').replaceChildren(
      ...(query ? shown : shown.slice(1)).map((item) => {
        const li = document.createElement('li');
        li.append(button(item));
        return li;
      }),
    );
    if (!items.length) $('list').textContent = 'Nothing copied yet. Copy something on any device, or send it from here.';
  }

  async function search() {
    const q = $('search').value.trim();
    if (!q) return;
    const res = await api('GET', '/v1/items?limit=200&q=' + encodeURIComponent(q)).catch(() => null);
    if (res && $('search').value.trim() === q) {
      found = res.items;
      render();
    }
  }

  async function load() {
    me = await api('GET', '/v1/me');
    const canReceive = me.mode === 'SYNC' || me.mode === 'RECEIVE_ONLY';
    $('sendForm').hidden = !(me.mode === 'SYNC' || me.mode === 'SEND_ONLY');
    items = canReceive ? (await api('GET', '/v1/items?limit=100')).items : [];
    render();
    await search();
  }

  function connect() {
    if (!token) return;
    // A device that may not receive gets no socket (the hub refuses it). Ask again now and then in case that changes.
    if (me && (me.mode === 'SEND_ONLY' || me.mode === 'DISABLED')) {
      lastHeard = Date.now();
      load().then(
        () => ($('status').textContent = me.mode === 'DISABLED' ? 'Switched off on the hub' : 'Connected, send only'),
        (e) => (e.status === 401 ? forget() : ($('status').textContent = 'Hub not reachable, retrying')),
      );
      return;
    }
    if (socket) socket.onclose = null;
    socket?.close();
    socket = new WebSocket('ws://' + location.host + '/v1/ws?token=' + encodeURIComponent(token));
    lastHeard = Date.now();
    socket.onopen = () => {
      $('status').textContent = 'Connected';
      load().catch(() => {});
    };
    socket.onmessage = (e) => {
      lastHeard = Date.now();
      const ev = JSON.parse(e.data);
      if (ev.type === 'item') items = [ev.item, ...items.filter((i) => i.id !== ev.item.id)];
      else if (ev.type === 'item.updated') items = items.map((i) => (i.id === ev.item.id ? ev.item : i));
      else if (ev.type === 'item.deleted') items = items.filter((i) => i.id !== ev.id);
      else if (ev.type === 'resync') return void load().catch(() => {});
      else return;
      render();
      search();
    };
    socket.onclose = () => {
      $('status').textContent = 'Hub not reachable, retrying';
      lastHeard = 0;
      // If the hub dropped us because this device was disconnected there, say so instead of retrying forever.
      api('GET', '/v1/me').catch((e) => {
        if (e.status === 401) {
          forget();
          toast('This device was disconnected');
        }
      });
    };
  }

  function start() {
    $('pairing').hidden = true;
    $('app').hidden = false;
    $('admin').hidden = !local;
    $('self').hidden = local; // the hub computer's own dashboard has no use for disconnecting itself
    load().then(connect, (e) => (e.status === 401 ? forget() : connect())).then(loadDevices);
    timers.forEach(clearInterval);
    timers = [
      // Reconnect when the socket is gone or silent, for example after the phone slept.
      setInterval(() => {
        if (!document.hidden && Date.now() - lastHeard > 45000) connect();
      }, 3000),
      setInterval(() => !document.hidden && loadDevices(), 5000),
    ];
  }

  // The hub computer's dashboard lists every paired device with a button to disconnect it.
  async function loadDevices() {
    if (!local || !token || !me) return; // without knowing which device this is, the list could offer to disconnect itself
    let list;
    try {
      list = (await api('GET', '/v1/admin/devices')).devices;
    } catch {
      return;
    }
    $('devices').replaceChildren(
      ...list.map((d) => {
        const li = document.createElement('li');
        li.className = 'device';
        const info = document.createElement('span');
        const title = document.createElement('strong');
        title.textContent = d.name;
        const detail = document.createElement('small');
        detail.textContent = (d.online ? 'Connected now' : 'Last seen ' + ago(d.lastSeen)) + ', ' + d.platform + ', ' + d.mode.toLowerCase().replace('_', ' ');
        info.append(title, detail);
        li.append(info);
        if (d.id === me?.id) {
          detail.textContent = 'This dashboard';
        } else {
          const b = document.createElement('button');
          b.type = 'button';
          b.textContent = 'Disconnect';
          b.setAttribute('aria-label', 'Disconnect ' + d.name);
          b.onclick = async () => {
            if (!confirm('Disconnect "' + d.name + '"? It stops syncing until it is paired again.')) return;
            try {
              await api('DELETE', '/v1/admin/devices/' + d.id);
              toast('Disconnected ' + d.name);
              loadDevices();
            } catch (err) {
              toast(err.message);
            }
          };
          li.append(b);
        }
        return li;
      }),
    );
  }

  function forget() {
    localStorage.removeItem(KEY);
    token = null;
    me = null;
    selected = null;
    timers.forEach(clearInterval);
    timers = [];
    if (socket) {
      socket.onclose = null;
      socket.close();
      socket = null;
    }
    $('app').hidden = true;
    $('pairing').hidden = false;
    $('status').textContent = 'Not paired';
  }

  async function pair(secret) {
    const res = await api('POST', '/v1/pair', { name, platform, ...secret });
    token = res.deviceToken;
    localStorage.setItem(KEY, token);
    start();
  }

  $('pairForm').onsubmit = (e) => {
    e.preventDefault();
    pair({ code: $('code').value.replace(/\s/g, '') }).catch((err) => toast(err.message));
  };
  $('sendForm').onsubmit = (e) => {
    e.preventDefault();
    api('POST', '/v1/items', { content: $('text').value.replace(/\r\n/g, '\n') }).then(
      () => {
        $('text').value = '';
        toast('Sent');
      },
      (err) => toast(err.message),
    );
  };
  $('search').oninput = () => {
    found = null;
    render();
    search();
  };
  $('select').onclick = () => setSelection(new Set());
  $('cancel').onclick = () => setSelection(null);
  $('selectAll').onclick = () => setSelection(new Set(shownIds));
  $('delete').onclick = async () => {
    const ids = chosen(); // fixed now: copies arriving while the question is open are not included
    if (!confirm('Delete ' + ids.length + (ids.length === 1 ? ' item' : ' items') + '? They are removed from history on all devices. This cannot be undone.')) return;
    try {
      const res = await api('POST', '/v1/items/delete', { ids });
      toast('Deleted ' + res.deleted);
      setSelection(null);
      await load();
    } catch (err) {
      toast(err.message);
    }
  };
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    connect();
    loadDevices();
  });
  $('disconnect').onclick = async () => {
    if (!confirm('Disconnect this device from Clip Hub? To connect it again you will scan a new QR code.')) return;
    try {
      await api('DELETE', '/v1/me');
    } catch (err) {
      if (err.status !== 401) return toast(err.message); // 401 means it was already removed
    }
    forget();
    toast('Disconnected');
  };
  $('addPhone').onclick = async () => {
    try {
      const p = await api('POST', '/v1/admin/pairing', {});
      if (!p.webLinks.length) return toast('The laptop is not on a network');
      const img = document.createElement('img');
      img.src = p.qr[0];
      img.alt = 'Pairing QR code';
      const note = document.createElement('p');
      note.textContent = 'Scan with the phone camera within 5 minutes. Or open http://' + p.addresses[0] + ':' + location.port + ' and type ' + p.code;
      $('qr').replaceChildren(img, note);
    } catch (err) {
      toast(err.message);
    }
  };

  (async () => {
    // The QR code carries a one-time token after "#", which is never sent to any server log. Remove it at once.
    const secret = new URLSearchParams(location.hash.slice(1)).get('pair');
    if (location.hash) history.replaceState(null, '', location.pathname);
    if (token && (await api('GET', '/v1/me').then(() => true, (e) => e.status !== 401))) return start();
    forget();
    try {
      if (secret) await pair({ token: secret });
      else if (local) await pair({ token: (await api('POST', '/v1/admin/pairing', {})).token });
    } catch (err) {
      toast(err.message);
    }
  })();
})();
