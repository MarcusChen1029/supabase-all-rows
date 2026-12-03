// createClient also builds a realtime client. Node 20 has no built-in WebSocket, and newer
// supabase-js versions refuse to build that client there unless they are given one.
// These tests never open a socket: this stand-in only lets the client be created.
class NoSocket {
  constructor() {
    throw new Error('the tests do not open sockets')
  }
}

/** Options every test client shares. Add `global.fetch` per test. */
export const baseOptions = {
  auth: { persistSession: false, autoRefreshToken: false },
  realtime: { transport: NoSocket as never },
}
