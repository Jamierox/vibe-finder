// Small wrapper around localStorage that never throws (private mode, blocked storage, ...).
const mem = {};
const PREFIX = 'vf_';

export const store = {
  get(key, fallback = null) {
    try {
      const raw = localStorage.getItem(PREFIX + key);
      return raw === null ? fallback : JSON.parse(raw);
    } catch {
      return key in mem ? mem[key] : fallback;
    }
  },
  set(key, value) {
    mem[key] = value;
    try {
      localStorage.setItem(PREFIX + key, JSON.stringify(value));
    } catch {}
  },
  remove(key) {
    delete mem[key];
    try {
      localStorage.removeItem(PREFIX + key);
    } catch {}
  },
};
