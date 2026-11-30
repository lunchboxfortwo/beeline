// Minimal Expo Go in-memory stub for react-native-mmkv (unavailable in Expo Go).
class MMKV {
  constructor() {
    this._map = new Map();
  }
  getString(key) {
    const v = this._map.get(key);
    return typeof v === 'string' ? v : undefined;
  }
  getBoolean(key) {
    const v = this._map.get(key);
    return typeof v === 'boolean' ? v : undefined;
  }
  getNumber(key) {
    const v = this._map.get(key);
    return typeof v === 'number' ? v : undefined;
  }
  set(key, value) {
    this._map.set(key, value);
  }
  delete(key) {
    this._map.delete(key);
  }
  remove(key) {
    this._map.delete(key);
  }
  contains(key) {
    return this._map.has(key);
  }
  getAllKeys() {
    return Array.from(this._map.keys());
  }
  clearAll() {
    this._map.clear();
  }
  addOnValueChangedListener() {
    return { remove() {} };
  }
}

module.exports = {
  __esModule: true,
  MMKV,
  createMMKV: () => new MMKV(),
};
