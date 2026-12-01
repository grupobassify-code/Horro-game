import { initializeApp, getApps, type FirebaseApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signOut,
  onAuthStateChanged,
  setPersistence,
  browserLocalPersistence,
  type Auth,
  type User,
} from 'firebase/auth';
import { createClient, type RealtimeChannel, type SupabaseClient } from '@supabase/supabase-js';

export const SUPABASE_URL = 'https://zrjyzqnqwodhsjlftcep.supabase.co';
export const SUPABASE_ANON_KEY = 'sb_publishable_jSxMFcLPVNxnZxtHELgJxg_H2MCoyyd';

const firebaseConfig = {
  apiKey: 'AIzaSyDgP4dg5agSXIDfyt5uOtZkkAl4xYyFFv4',
  authDomain: 'inbound-sublime-qjq9c.firebaseapp.com',
  projectId: 'inbound-sublime-qjq9c',
  storageBucket: 'inbound-sublime-qjq9c.firebasestorage.app',
  messagingSenderId: '858159673042',
  appId: '1:858159673042:web:0129ae8cdeb4cf9091070b',
};

export interface OnlineUser {
  uid: string;
  email: string;
  name: string;
  photoURL: string;
}

export interface RoomPlayer {
  uid: string;
  email: string;
  name: string;
  photoURL: string;
  skin: string;
  isHost: boolean;
  joinedAt: number;
  inTent?: boolean;
  brLevel?: number;
  started?: boolean;
}

export interface RoomInvite {
  roomCode: string;
  fromEmail: string;
  fromName: string;
  fromPhoto: string;
  hostSkin: string;
  toEmail: string;
  createdAt: number;
}

export interface InvitedPeerStatus {
  email: string;
  online: boolean;
  inRoom: boolean;
  name: string;
}

export interface OnlineStateSnapshot {
  authReady: boolean;
  user: OnlineUser | null;
  skin: string;
  roomCode: string;
  isHost: boolean;
  hostUid: string;
  roomStatus: 'idle' | 'connecting' | 'connected' | 'error';
  lobbyStatus: 'idle' | 'connecting' | 'connected' | 'error';
  players: RoomPlayer[];
  invitedEmails: string[];
  invitedStatuses: InvitedPeerStatus[];
  receivedInvites: RoomInvite[];
  initialJoinCode: string;
  lastError: string;
}

export type GameEventHandler = (event: string, payload: Record<string, unknown>) => void;
export type StateChangeHandler = (snapshot: OnlineStateSnapshot) => void;

const SKIN_IDS = new Set(['ranger', 'explorer', 'medic', 'lumberjack', 'investigator', 'shadow']);
const LS_SKIN_KEY = 'cabana_online_skin';

function readInitialSkin(): string {
  try {
    const s = localStorage.getItem(LS_SKIN_KEY);
    if (s && SKIN_IDS.has(s)) return s;
  } catch {
    // ignore storage blocks
  }
  return 'ranger';
}

function readJoinCodeFromUrl(): string {
  try {
    const p = new URLSearchParams(window.location.search);
    const raw = (p.get('sala') || p.get('room') || '').trim().toUpperCase();
    return raw.replace(/[^A-Z0-9-]/g, '').slice(0, 16);
  } catch {
    return '';
  }
}

function normalizeRoomCode(raw: string): string {
  const clean = raw.trim().toUpperCase().replace(/[^A-Z0-9-]/g, '');
  if (!clean) return '';
  if (clean.startsWith('PINAR-')) return clean.slice(0, 12);
  if (clean.length <= 5) return `PINAR-${clean}`;
  return clean.slice(0, 12);
}

function generateRoomCode(): string {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let suffix = '';
  for (let i = 0; i < 4; i++) {
    suffix += chars[Math.floor(Math.random() * chars.length)];
  }
  return `PINAR-${suffix}`;
}

class CabanaOnlineService {
  private firebaseApp: FirebaseApp;
  private auth: Auth;
  private provider: GoogleAuthProvider;
  private supabase: SupabaseClient;

  private authReady = false;
  private user: OnlineUser | null = null;
  private skin: string = readInitialSkin();
  private roomCode = '';
  private isHost = false;
  private hostUid = '';
  private roomStatus: OnlineStateSnapshot['roomStatus'] = 'idle';
  private lobbyStatus: OnlineStateSnapshot['lobbyStatus'] = 'idle';
  private players: RoomPlayer[] = [];
  private invitedEmails: string[] = [];
  private broadcastInvites: Map<string, RoomInvite> = new Map();
  private lobbyPeers: Map<string, { email: string; name: string; roomCode: string; isHost: boolean; skin: string; photoURL: string; invitedEmails: string[]; uid: string; updatedAt: number }> = new Map();
  private initialJoinCode: string = readJoinCodeFromUrl();
  private lastError = '';
  private inTent = false;
  private brLevel = 0;
  private started = false;

  private lobbyChannel: RealtimeChannel | null = null;
  private roomChannel: RealtimeChannel | null = null;

  private stateListeners = new Set<StateChangeHandler>();
  private eventListeners = new Set<GameEventHandler>();

  constructor() {
    this.firebaseApp = getApps().length ? getApps()[0] : initializeApp(firebaseConfig);
    this.auth = getAuth(this.firebaseApp);
    this.provider = new GoogleAuthProvider();
    this.provider.setCustomParameters({ prompt: 'select_account' });
    setPersistence(this.auth, browserLocalPersistence).catch(() => {});

    this.supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      realtime: {
        params: {
          eventsPerSecond: 15,
        },
      },
    });

    onAuthStateChanged(this.auth, (fbUser: User | null) => {
      this.authReady = true;
      if (fbUser && fbUser.email) {
        this.user = {
          uid: fbUser.uid,
          email: fbUser.email.toLowerCase(),
          name: fbUser.displayName || fbUser.email.split('@')[0],
          photoURL: fbUser.photoURL || '',
        };
        this.lastError = '';
        this.connectLobby();
      } else {
        this.user = null;
        this.leaveRoom();
        this.disconnectLobby();
      }
      this.emitState();
    });
  }

  private buildSnapshot(): OnlineStateSnapshot {
    const myEmail = this.user?.email || '';
    const roomEmails = new Set(this.players.map((p) => p.email.toLowerCase()));

    const invitedStatuses: InvitedPeerStatus[] = this.invitedEmails.map((em) => {
      const peer = this.lobbyPeers.get(em);
      return {
        email: em,
        online: Boolean(peer),
        inRoom: roomEmails.has(em) || Boolean(peer && peer.roomCode && peer.roomCode === this.roomCode),
        name: peer?.name || em.split('@')[0],
      };
    });

    const inviteMap = new Map<string, RoomInvite>();
    if (myEmail) {
      for (const peer of this.lobbyPeers.values()) {
        if (
          peer.roomCode &&
          peer.email !== myEmail &&
          Array.isArray(peer.invitedEmails) &&
          peer.invitedEmails.includes(myEmail)
        ) {
          inviteMap.set(peer.roomCode, {
            roomCode: peer.roomCode,
            fromEmail: peer.email,
            fromName: peer.name,
            fromPhoto: peer.photoURL,
            hostSkin: peer.skin || 'ranger',
            toEmail: myEmail,
            createdAt: peer.updatedAt || Date.now(),
          });
        }
      }
      for (const [code, inv] of this.broadcastInvites.entries()) {
        if (inv.toEmail === myEmail && !inviteMap.has(code)) {
          // Keep direct broadcasts for 15 minutes max if host is temporarily reconnecting
          if (Date.now() - inv.createdAt < 15 * 60 * 1000) {
            inviteMap.set(code, inv);
          }
        }
      }
    }

    const receivedInvites = Array.from(inviteMap.values()).sort((a, b) => b.createdAt - a.createdAt);

    return {
      authReady: this.authReady,
      user: this.user,
      skin: this.skin,
      roomCode: this.roomCode,
      isHost: this.isHost,
      hostUid: this.hostUid,
      roomStatus: this.roomStatus,
      lobbyStatus: this.lobbyStatus,
      players: [...this.players],
      invitedEmails: [...this.invitedEmails],
      invitedStatuses,
      receivedInvites,
      initialJoinCode: this.initialJoinCode,
      lastError: this.lastError,
    };
  }

  private emitState() {
    const snap = this.buildSnapshot();
    for (const cb of this.stateListeners) {
      try {
        cb(snap);
      } catch (err) {
        console.error('Online state listener error', err);
      }
    }
  }

  private emitGameEvent(event: string, payload: Record<string, unknown>) {
    for (const cb of this.eventListeners) {
      try {
        cb(event, payload);
      } catch (err) {
        console.error('Online event listener error', err);
      }
    }
  }

  public getSnapshot(): OnlineStateSnapshot {
    return this.buildSnapshot();
  }

  public subscribeState(cb: StateChangeHandler): () => void {
    this.stateListeners.add(cb);
    cb(this.buildSnapshot());
    return () => {
      this.stateListeners.delete(cb);
    };
  }

  public subscribeEvents(cb: GameEventHandler): () => void {
    this.eventListeners.add(cb);
    return () => {
      this.eventListeners.delete(cb);
    };
  }

  public async signInWithGoogle(): Promise<{ ok: boolean; error?: string }> {
    this.lastError = '';
    try {
      await signInWithPopup(this.auth, this.provider);
      return { ok: true };
    } catch (err: unknown) {
      const e = err as { code?: string; message?: string };
      let msg = 'No se pudo iniciar sesión con Google.';
      if (e?.code === 'auth/popup-closed-by-user') msg = 'Cerraste la ventana de inicio de sesión.';
      else if (e?.code === 'auth/popup-blocked') msg = 'El navegador bloqueó la ventana de Google. Permite ventanas emergentes.';
      else if (e?.code === 'auth/unauthorized-domain') msg = 'Dominio no autorizado en Firebase Auth (' + window.location.hostname + ').';
      else if (e?.message) msg = e.message;
      this.lastError = msg;
      this.emitState();
      return { ok: false, error: msg };
    }
  }

  public async signOutGoogle(): Promise<void> {
    this.leaveRoom();
    this.disconnectLobby();
    this.invitedEmails = [];
    this.broadcastInvites.clear();
    try {
      await signOut(this.auth);
    } catch {
      // ignore
    }
    this.emitState();
  }

  public setSkin(skinId: string) {
    if (!SKIN_IDS.has(skinId)) return;
    this.skin = skinId;
    try {
      localStorage.setItem(LS_SKIN_KEY, skinId);
    } catch {
      // ignore
    }
    this.trackLobbyPresence();
    this.trackRoomPresence();
    this.emitState();
  }

  private connectLobby() {
    if (!this.user) return;
    if (this.lobbyChannel) return;
    this.lobbyStatus = 'connecting';
    this.emitState();

    const ch = this.supabase.channel('cabana:lobby', {
      config: {
        presence: { key: this.user.uid },
        broadcast: { self: false },
      },
    });

    ch.on('presence', { event: 'sync' }, () => {
      if (this.started && this.roomStatus === 'connected') return;
      const state = ch.presenceState();
      const nextPeers = new Map<
        string,
        {
          email: string;
          name: string;
          roomCode: string;
          isHost: boolean;
          skin: string;
          photoURL: string;
          invitedEmails: string[];
          uid: string;
          updatedAt: number;
        }
      >();
      Object.values(state).forEach((entries) => {
        const list = entries as Array<Record<string, unknown>>;
        for (const entry of list) {
          const em = typeof entry.email === 'string' ? entry.email.toLowerCase() : '';
          if (!em) continue;
          const prev = nextPeers.get(em);
          const updatedAt = Number(entry.updatedAt || 0);
          if (!prev || updatedAt >= prev.updatedAt) {
            nextPeers.set(em, {
              uid: String(entry.uid || ''),
              email: em,
              name: String(entry.name || em.split('@')[0]),
              roomCode: String(entry.roomCode || ''),
              isHost: Boolean(entry.isHost),
              skin: String(entry.skin || 'ranger'),
              photoURL: String(entry.photoURL || ''),
              invitedEmails: Array.isArray(entry.invitedEmails)
                ? entry.invitedEmails.map((x) => String(x).toLowerCase())
                : [],
              updatedAt,
            });
          }
        }
      });
      this.lobbyPeers = nextPeers;
      this.emitState();
    });

    ch.on('broadcast', { event: 'invite' }, ({ payload }) => {
      if (!payload || typeof payload !== 'object') return;
      const p = payload as Record<string, unknown>;
      const toEmail = typeof p.toEmail === 'string' ? p.toEmail.toLowerCase().trim() : '';
      const myEmail = this.user?.email.toLowerCase() || '';
      if (!myEmail || toEmail !== myEmail) return;
      const roomCode = normalizeRoomCode(String(p.roomCode || ''));
      if (!roomCode) return;
      this.broadcastInvites.set(roomCode, {
        roomCode,
        fromEmail: String(p.fromEmail || ''),
        fromName: String(p.fromName || 'Jugador'),
        fromPhoto: String(p.fromPhoto || ''),
        hostSkin: String(p.hostSkin || 'ranger'),
        toEmail,
        createdAt: Number(p.createdAt || Date.now()),
      });
      this.emitState();
    });

    ch.subscribe(async (status) => {
      if (status === 'SUBSCRIBED') {
        this.lobbyStatus = 'connected';
        await this.trackLobbyPresence();
      } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
        this.lobbyStatus = 'error';
      }
      this.emitState();
    });

    this.lobbyChannel = ch;
  }

  private disconnectLobby() {
    if (this.lobbyChannel) {
      try {
        this.supabase.removeChannel(this.lobbyChannel);
      } catch {
        // ignore
      }
      this.lobbyChannel = null;
    }
    this.lobbyPeers.clear();
    this.lobbyStatus = 'idle';
  }

  private async trackLobbyPresence() {
    if (!this.lobbyChannel || !this.user || this.lobbyStatus !== 'connected') return;
    try {
      await this.lobbyChannel.track({
        uid: this.user.uid,
        email: this.user.email,
        name: this.user.name,
        photoURL: this.user.photoURL,
        skin: this.skin,
        roomCode: this.roomCode,
        isHost: this.isHost,
        invitedEmails: this.isHost ? this.invitedEmails : [],
        updatedAt: Date.now(),
      });
    } catch {
      // ignore transient track failures
    }
  }

  public async createRoom(skinId?: string): Promise<{ ok: boolean; roomCode?: string; error?: string }> {
    if (!this.user) {
      return { ok: false, error: 'Primero inicia sesión con tu cuenta de Google.' };
    }
    if (skinId) this.setSkin(skinId);
    const code = generateRoomCode();
    return this.connectToRoom(code, true);
  }

  public async joinRoom(rawCode: string, skinId?: string): Promise<{ ok: boolean; roomCode?: string; error?: string }> {
    if (!this.user) {
      return { ok: false, error: 'Primero inicia sesión con tu cuenta de Google.' };
    }
    const code = normalizeRoomCode(rawCode);
    if (!code || code.length < 7) {
      return { ok: false, error: 'Escribe un código de sala válido (ej.: PINAR-A7B2).' };
    }
    if (skinId) this.setSkin(skinId);
    this.broadcastInvites.delete(code);
    return this.connectToRoom(code, false);
  }

  private async connectToRoom(code: string, asHost: boolean): Promise<{ ok: boolean; roomCode?: string; error?: string }> {
    if (!this.user) return { ok: false, error: 'No autenticado.' };
    this.leaveRoom();

    this.roomCode = code;
    this.isHost = asHost;
    this.hostUid = asHost ? this.user.uid : '';
    this.roomStatus = 'connecting';
    this.lastError = '';
    this.players = [
      {
        uid: this.user.uid,
        email: this.user.email,
        name: this.user.name,
        photoURL: this.user.photoURL,
        skin: this.skin,
        isHost: asHost,
        joinedAt: Date.now(),
        inTent: this.inTent,
        brLevel: this.brLevel,
        started: this.started,
      },
    ];
    this.emitState();

    return new Promise((resolve) => {
      if (!this.user) {
        resolve({ ok: false, error: 'Sesión cerrada.' });
        return;
      }
      let settled = false;
      const myUid = this.user.uid;
      const ch = this.supabase.channel(`cabana:room:${code}`, {
        config: {
          presence: { key: myUid },
          broadcast: { self: false },
        },
      });

      const GAME_EVENTS = [
        'p:move',
        'blk',
        'prop_add',
        'prop_rm',
        'door',
        'prop_door',
        'curtain',
        'ignite',
        'page',
        'fx',
        'chat',
        'mob',
        'sync_req',
        'sync_init',
        'match_start',
      ];

      for (const evt of GAME_EVENTS) {
        ch.on('broadcast', { event: evt }, ({ payload }) => {
          if (!payload || typeof payload !== 'object') return;
          const data = payload as Record<string, unknown>;
          if (data.uid === myUid) return;
          this.emitGameEvent(evt, data);
        });
      }

      ch.on('presence', { event: 'sync' }, () => {
        const state = ch.presenceState();
        const nextPlayers: RoomPlayer[] = [];
        for (const entries of Object.values(state)) {
          const arr = entries as Array<Record<string, unknown>>;
          if (!arr || !arr.length) continue;
          const latest = arr[arr.length - 1];
          const uid = String(latest.uid || '');
          if (!uid) continue;
          nextPlayers.push({
            uid,
            email: String(latest.email || ''),
            name: String(latest.name || 'Jugador'),
            photoURL: String(latest.photoURL || ''),
            skin: String(latest.skin || 'ranger'),
            isHost: Boolean(latest.isHost),
            joinedAt: Number(latest.joinedAt || Date.now()),
            inTent: Boolean(latest.inTent),
            brLevel: Number(latest.brLevel || 0),
            started: Boolean(latest.started),
          });
        }
        nextPlayers.sort((a, b) => (a.isHost === b.isHost ? a.joinedAt - b.joinedAt : a.isHost ? -1 : 1));
        if (nextPlayers.length > 0) {
          const explicitHost = nextPlayers.find((p) => p.isHost) || nextPlayers[0];
          this.hostUid = explicitHost.uid;
          this.isHost = explicitHost.uid === myUid;
          this.players = nextPlayers;
          this.emitState();
        }
      });

      ch.on('presence', { event: 'join' }, ({ newPresences }) => {
        const list = (newPresences || []) as Array<Record<string, unknown>>;
        for (const item of list) {
          if (item && item.uid && item.uid !== myUid) {
            this.emitGameEvent('presence_join', item);
          }
        }
      });

      ch.on('presence', { event: 'leave' }, ({ leftPresences }) => {
        const list = (leftPresences || []) as Array<Record<string, unknown>>;
        for (const item of list) {
          if (item && item.uid && item.uid !== myUid) {
            this.emitGameEvent('presence_leave', item);
          }
        }
      });

      ch.subscribe(async (status) => {
        if (status === 'SUBSCRIBED') {
          this.roomStatus = 'connected';
          await this.trackRoomPresence();
          await this.trackLobbyPresence();
          // Re-send existing invites so newly created room announces immediately
          if (this.isHost && this.invitedEmails.length > 0) {
            for (const em of this.invitedEmails) {
              this.broadcastInviteToLobby(em);
            }
          }
          this.emitState();
          if (!settled) {
            settled = true;
            resolve({ ok: true, roomCode: code });
          }
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
          this.roomStatus = 'error';
          this.lastError = 'No se pudo conectar a la sala en Supabase Realtime.';
          this.emitState();
          if (!settled) {
            settled = true;
            resolve({ ok: false, error: this.lastError });
          }
        }
      });

      this.roomChannel = ch;
    });
  }

  private async trackRoomPresence() {
    if (!this.roomChannel || !this.user || this.roomStatus !== 'connected') return;
    try {
      await this.roomChannel.track({
        uid: this.user.uid,
        email: this.user.email,
        name: this.user.name,
        photoURL: this.user.photoURL,
        skin: this.skin,
        isHost: this.isHost,
        joinedAt: Date.now(),
        inTent: this.inTent,
        brLevel: this.brLevel,
        started: this.started,
      });
    } catch {
      // ignore transient track failures
    }
  }

  public updateRoomMeta(meta: { inTent?: boolean; brLevel?: number; started?: boolean }) {
    let changed = false;
    if (typeof meta.inTent === 'boolean' && meta.inTent !== this.inTent) {
      this.inTent = meta.inTent;
      changed = true;
    }
    if (typeof meta.brLevel === 'number' && meta.brLevel !== this.brLevel) {
      this.brLevel = meta.brLevel;
      changed = true;
    }
    if (typeof meta.started === 'boolean' && meta.started !== this.started) {
      this.started = meta.started;
      changed = true;
    }
    if (changed) this.trackRoomPresence();
  }

  public leaveRoom() {
    if (this.roomChannel) {
      try {
        this.supabase.removeChannel(this.roomChannel);
      } catch {
        // ignore
      }
      this.roomChannel = null;
    }
    this.roomCode = '';
    this.isHost = false;
    this.hostUid = '';
    this.roomStatus = 'idle';
    this.players = [];
    this.started = false;
    this.inTent = false;
    this.brLevel = 0;
    this.trackLobbyPresence();
    this.emitState();
  }

  private broadcastInviteToLobby(toEmail: string) {
    if (!this.lobbyChannel || !this.user || !this.roomCode) return;
    this.lobbyChannel
      .send({
        type: 'broadcast',
        event: 'invite',
        payload: {
          toEmail,
          fromEmail: this.user.email,
          fromName: this.user.name,
          fromPhoto: this.user.photoURL,
          hostSkin: this.skin,
          roomCode: this.roomCode,
          createdAt: Date.now(),
        },
      })
      .catch(() => {});
  }

  public async inviteByEmail(rawEmail: string): Promise<{ ok: boolean; email?: string; error?: string }> {
    if (!this.user) {
      return { ok: false, error: 'Inicia sesión con Google primero.' };
    }
    if (!this.roomCode) {
      return { ok: false, error: 'Crea o entra a una sala antes de invitar jugadores.' };
    }
    const email = rawEmail.trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return { ok: false, error: 'Ingresa un correo electrónico válido (ej.: amigo@gmail.com).' };
    }
    if (email === this.user.email.toLowerCase()) {
      return { ok: false, error: 'No puedes invitarte a ti mismo.' };
    }
    if (!this.invitedEmails.includes(email)) {
      this.invitedEmails = [...this.invitedEmails, email];
    }
    await this.trackLobbyPresence();
    this.broadcastInviteToLobby(email);
    this.emitState();
    return { ok: true, email };
  }

  public async removeInvite(rawEmail: string): Promise<void> {
    const email = rawEmail.trim().toLowerCase();
    this.invitedEmails = this.invitedEmails.filter((e) => e !== email);
    await this.trackLobbyPresence();
    this.emitState();
  }

  public dismissReceivedInvite(roomCode: string) {
    this.broadcastInvites.delete(roomCode);
    this.emitState();
  }

  public sendGameEvent(event: string, payload: Record<string, unknown>) {
    if (!this.roomChannel || this.roomStatus !== 'connected' || !this.user) return;
    this.roomChannel
      .send({
        type: 'broadcast',
        event,
        payload: {
          ...payload,
          uid: this.user.uid,
          email: this.user.email,
          name: this.user.name,
          skin: this.skin,
          ts: Date.now(),
        },
      })
      .catch(() => {});
  }

  public getInviteUrl(): string {
    if (!this.roomCode) return window.location.origin;
    const u = new URL(window.location.href);
    u.searchParams.set('sala', this.roomCode);
    return u.toString();
  }
}

declare global {
  interface Window {
    __CABANA_ONLINE__?: CabanaOnlineService;
  }
}

let singleton: CabanaOnlineService | null = null;

export function initOnlineBridge(): CabanaOnlineService {
  if (!singleton) {
    singleton = new CabanaOnlineService();
  }
  window.__CABANA_ONLINE__ = singleton;
  return singleton;
}
