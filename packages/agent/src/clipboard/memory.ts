import type { ClipboardPort } from '../ports.js';

/** A fake clipboard for tests: copy() is "the user copied something", with an optional change token and secret flag. */
export class MemoryClipboard implements ClipboardPort {
  text: string | null;
  version = 1;
  sensitive = false;
  failReads = 0;
  writes: string[] = [];
  changeToken?: () => number;
  constructor(initial: string | null = '', useToken = false) {
    this.text = initial;
    if (useToken) this.changeToken = () => this.version;
  }
  async read() {
    if (this.failReads > 0) {
      this.failReads--;
      throw new Error('clipboard is locked by another app');
    }
    return this.text;
  }
  async write(text: string) {
    this.text = text;
    this.version++;
    this.writes.push(text);
  }
  /** The user copies something in an app. */
  copy(text: string, sensitive = false) {
    this.text = text;
    this.sensitive = sensitive;
    this.version++;
  }
  isSensitive = () => this.sensitive;
}
