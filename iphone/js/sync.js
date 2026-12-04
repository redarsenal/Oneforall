// OneforAll - synchro entre appareils (API : sync/worker.js). Profils, chaînes favorites, réglages, position dans le Direct.
// Chaque clé a sa date de modification ; en cas de conflit la plus récente gagne. Rien de secret n'est envoyé (ni IPTV, ni Trakt, ni addons).
const SYNC_PREFIX = 'ofa_';
const SYNC_CFG = ['subLang'];   // le reste de cfg dépend de l'appareil (lecteur, relais…) et diffère entre la TV et l'iPhone
const syncKeyOk = k => /^(profiles|kidpin|suboff|introl|live_last|livesrc|cfg|(livefav|cw|lib|hist|pos|recent)_[A-Za-z0-9_-]{1,40})$/.test(k);   // clé telle qu'elle voyage sur le serveur
// Données propres à chaque profil : « <nom>_<id du profil> » sur le serveur.
// L'iPhone n'a qu'un profil : il suit celui choisi dans Réglages (syncpid) et lit/écrit ses clés sans suffixe.
const SYNC_PER = ['cw', 'lib', 'hist', 'pos', 'recent', 'livefav'];
const syncRemote = k => (SYNC_PER.indexOf(k) < 0 ? k : (store.get('syncpid', null) ? k + '_' + store.get('syncpid', null) : null));
const syncLocal = r => {
  const m = r.match(/^(cw|lib|hist|pos|recent|livefav)_(.+)$/);
  return m ? (m[2] === store.get('syncpid', null) ? m[1] : null) : r;
};
// Listes d'éléments à identifiant (Ma liste, historique) : le serveur les fusionne titre par titre au lieu de garder la plus récente en entier.
const syncIsList = k => /^(lib|hist)_/.test(k);
const syncProj = (k, v) => {
  if (k !== 'cfg') return v;
  const o = {}; SYNC_CFG.forEach(n => { if (v && v[n] !== undefined) o[n] = v[n]; });
  return o;
};
const SYNC_URL_DEFAULT = 'https://oneforall-sync.galletjulien59-6fc.workers.dev';
const Sync = {
  // Adresse publique du Worker de sync/ (voir sync/LISEZMOI.md) ; vide = pas de synchro.
  url: () => (window.SYNC_URL || SYNC_URL_DEFAULT || '').replace(/\/+$/, ''),
  id: () => store.get('syncid', null),
  on() { return !!(this.url() && this.id()); },
  meta: store.get('syncmeta', {}),   // { clé: { t: date de modif, s: valeur synchronisée en texte } }
  busy: false, applying: false,
  async call(path, body) {
    const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 12000);
    try {
      const r = await fetch(this.url() + path, { method: 'POST', body: JSON.stringify(body || {}), signal: ctl.signal });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw Object.assign(new Error(d.error || ('Erreur ' + r.status)), { status: r.status });
      return d;
    } finally { clearTimeout(to); }
  },
  // Appelé à chaque store.set : date la clé si sa partie synchronisée a vraiment changé.
  touch(k, v) {
    const rk = syncRemote(k);
    if (this.applying || !this.on() || !rk || !syncKeyOk(rk)) return;
    const s = JSON.stringify(syncProj(rk, v)), m = this.meta[rk];
    if (m && m.s === s) return;
    const nm = { t: Date.now(), s, u: 1 };   // u : pas encore envoyé
    // Une liste modifiée garde la version d'avant (b) pour que le serveur sache ce qui a été ajouté ou retiré ici.
    if (syncIsList(rk)) { nm.d = 1; nm.b = m ? (m.d ? (m.b || '[]') : m.s) : '[]'; }
    this.meta[rk] = nm;
    store.set('syncmeta', this.meta);
    this.push();
  },
  // Clés locales jamais encore synchronisées : date 1 (plus vieilles que tout), pour que l'autre appareil gagne s'il a des données.
  scan() {
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const n = localStorage.key(i);
        if (!n || n.indexOf(SYNC_PREFIX) !== 0) continue;
        const lk = n.slice(SYNC_PREFIX.length), k = syncRemote(lk);
        if (k && syncKeyOk(k) && !this.meta[k]) this.meta[k] = syncIsList(k) ? { t: 1, s: JSON.stringify(syncProj(k, store.get(lk, null))), d: 1, b: '[]', u: 1 } : { t: 1, s: JSON.stringify(syncProj(k, store.get(lk, null))), u: 1 };
      }
    } catch (e) {}
  },
  // Pendant une lecture, aucune synchro en tâche de fond (la connexion et la batterie vont à la vidéo) : elle part après la sortie du lecteur.
  playing: () => typeof curScreen === 'function' && ((curScreen() || {}).cls === 'pl'),
  async run(quiet) {
    if (!this.on() || this.busy) return false;
    if (quiet && this.playing()) { this.later = true; return false; }
    this.later = false;
    this.busy = true;
    try {
      this.scan();
      // Allégée : seules les clés modifiées depuis le dernier envoi partent, et le serveur ne renvoie que ce qui diffère de `have`.
      // Le premier échange après une mise à jour envoie tout (les anciennes versions ne marquaient pas ce qui restait à envoyer).
      const all = !store.get('synclight', 0), keys = {}, have = {};
      Object.keys(this.meta).forEach(k => {
        const m = this.meta[k];
        have[k] = m.t;
        if (!all && !m.u && !m.d) return;
        keys[k] = { v: JSON.parse(m.s), t: m.t };
        if (m.d) keys[k].b = JSON.parse(m.b || '[]');
      });
      const d = await this.call('/sync/' + this.id(), { keys, have });
      if (all) store.set('synclight', 1);
      Object.keys(keys).forEach(k => { const m = this.meta[k]; if (m && m.t === keys[k].t) delete m.u; });
      // Les listes envoyées sont fusionnées côté serveur : leur version d'avant ne sert plus (sauf si elles ont encore changé pendant l'envoi).
      Object.keys(keys).forEach(k => { const m = this.meta[k]; if (m && m.d && m.t === keys[k].t) { delete m.d; delete m.b; } });
      let changed = 0;
      this.applying = true;
      try {
        Object.keys(d.keys || {}).forEach(k => {
          const r = d.keys[k], m = this.meta[k];
          const lk = syncLocal(k);
          if (!lk || !syncKeyOk(k) || (m && m.t >= r.t)) return;
          const s = JSON.stringify(r.v);
          if (!m || m.s !== s) {
            if (k === 'cfg') store.set('cfg', Object.assign({}, store.get('cfg', {}), r.v || {}));
            else store.set(lk, r.v);
            changed++;
          }
          this.meta[k] = { t: r.t, s };
        });
      } finally { this.applying = false; }
      // Premier échange : l'iPhone suit par défaut le premier profil reçu (modifiable dans Réglages).
      const ps = store.get('profiles', []);
      if (!store.get('syncpid', null) && ps.length) { store.set('syncpid', ps[0].id); this.push(); }
      store.set('syncmeta', this.meta);
      store.set('synclast', Date.now());
      // Les écrans gardent profils et favoris en mémoire : on recharge pour les relire, mais jamais pendant une lecture.
      if (changed) this.reload(quiet);
      return true;
    } catch (e) {
      // Le groupe a été supprimé depuis un autre appareil : on s'en détache, les données restent sur cet appareil.
      if (e.status === 410) { this.leave(); toast('Le groupe de synchro a été supprimé : synchro arrêtée sur cet appareil.', true); return false; }
      if (!quiet) toast('Synchro : ' + (e.name === 'AbortError' ? 'pas de réponse' : e.message), true);
      return false;
    } finally { this.busy = false; }
  },
  reload(quiet) {
    if (window.SYNC_NO_RELOAD) return;
    const playing = (typeof cur !== 'undefined' && cur && cur.isPlayer) || (typeof curScreen === 'function' && (curScreen() || {}).cls === 'pl');
    if (playing) { this.pending = true; return; }
    this.pending = false;
    toast('Synchronisé, mise à jour…');
    setTimeout(() => location.reload(), 600);
  },
  push: debounce(() => Sync.run(true), 4000),
  async start() {
    const code = await this.call('/pair', { id: this.id() || undefined });
    store.set('syncid', code.id);
    this.meta = this.meta || {};
    this.scan(); store.set('syncmeta', this.meta);
    await this.run(true);
    return code.code;
  },
  async newCode() { return (await this.call('/pair', { id: this.id() })).code; },
  async join(code) {
    const d = await this.call('/join', { code });
    store.set('syncid', d.id);
    this.meta = {}; store.set('syncmeta', this.meta);
    await this.run(true);
    return true;
  },
  // Supprime le groupe sur le serveur (les autres appareils s'en détachent à leur prochaine synchro), puis quitte ici.
  async forget() { await this.call('/forget/' + this.id()); this.leave(); },
  leave() { store.set('syncid', null); this.meta = {}; store.set('syncmeta', {}); }
};
// Toute écriture d'une clé synchronisée est datée au passage.
(function () {
  const raw = store.set.bind(store);
  store.set = (k, v) => { const r = raw(k, v); Sync.touch(k, v); return r; };
})();
