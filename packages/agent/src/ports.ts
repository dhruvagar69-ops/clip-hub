/** What the engine needs from an operating system's clipboard. Windows, Linux and the tests each provide one. */
export interface ClipboardPort {
  read(): Promise<string | null>;
  write(text: string): Promise<void>;
  /** A cheap number that changes whenever the clipboard changes (the Windows sequence number). Undefined: poll by reading. */
  changeToken?(): number | null;
  /** True when the current content is marked secret by the app that copied it (password managers). */
  isSensitive?(): boolean;
}
