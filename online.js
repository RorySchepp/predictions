/* Predictions: online rooms over Firebase Realtime Database. No game rules here: app.js hands over game strings
   and gets them back. Needs firebase-config.js loaded first; the Firebase SDK itself only loads once a room is used.

   A room lives at rooms/<id>:
     game     the game string (the same packing as the address, without the seat and link flags)
     created  when the room was made
     joined   { R, B }: a seat that has ever opened the room
     online   { R, B }: a seat whose page is connected right now; the server clears it when the connection drops */
'use strict';

const Online = (() => {
  const SDK = 'https://www.gstatic.com/firebasejs/13.4.0';
  const ID_CHARS = 'abcdefghijkmnpqrstuvwxyz23456789';   // 32 characters, no l/o/0/1
  const available = typeof FIREBASE_CONFIG === 'object' && FIREBASE_CONFIG !== null;
  let fb = null, db = null, loading = null;
  let room = '', seat = '', offs = [], last = null;

  function load() {
    loading ??= Promise.all([import(`${SDK}/firebase-app.js`), import(`${SDK}/firebase-database.js`)])
      .then(([app, rtdb]) => { fb = rtdb; db = rtdb.getDatabase(app.initializeApp(FIREBASE_CONFIG)); })
      .catch(e => { loading = null; throw e; });
    return loading;
  }
  const at = (id, path = '') => fb.ref(db, `rooms/${id}${path && '/' + path}`);

  function newId() {
    return [...crypto.getRandomValues(new Uint8Array(10))].map(b => ID_CHARS[b % 32]).join('');
  }

  async function create(id, game, mySeat, on) {
    await load();
    await fb.set(at(id), { game, created: fb.serverTimestamp(), joined: { [mySeat]: true } });
    return open(id, mySeat, on);
  }

  /* Follow a room. on.room(id, value) fires with the whole room (null if there's no such room),
     on.connection(id, up) when the link to the server drops or comes back, on.error(id) if reading is refused. */
  async function open(id, mySeat, on) {
    close();
    room = id; seat = mySeat;
    await load();
    if (room !== id) return;   // left again while the SDK loaded
    const me = at(id, `online/${mySeat}`);
    let first = true;
    offs.push(fb.onValue(at(id), snap => {
      last = snap.val();
      if (first && last?.game) {
        first = false;
        if (!last.joined?.[mySeat]) fb.set(at(id, `joined/${mySeat}`), true).catch(() => {});
      }
      on.room(id, last);
    }, () => on.error(id)));
    offs.push(fb.onValue(fb.ref(db, '.info/connected'), snap => {
      const up = snap.val() === true;
      if (up) fb.onDisconnect(me).remove().then(() => fb.set(me, true)).catch(() => {});
      on.connection(id, up);
    }));
  }

  function close() {
    offs.forEach(off => off());
    offs = [];
    if (room && db) {
      const me = at(room, `online/${seat}`);
      fb.onDisconnect(me).cancel().catch(() => {});
      fb.remove(me).catch(() => {});
    }
    room = ''; seat = ''; last = null;
  }

  /* Write a new position, but only if the room still holds `prev`, the position it was made from.
     Resolves to { committed, game }, where game is what the room holds afterwards. */
  async function push(prev, next) {
    if (!room) return { committed: false, game: null };
    const r = await fb.runTransaction(at(room, 'game'), cur => (cur === prev || cur === null ? next : undefined),
                                      { applyLocally: false });
    return { committed: r.committed, game: r.snapshot.val() };
  }

  return { available, newId, create, open, close, push, lastGame: () => last?.game ?? null };
})();
