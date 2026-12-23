declare module 'foliate-js/view.js' {
  export function makeBook(...args: unknown[]): unknown;
  export class Overlayer {
    constructor(...args: unknown[]): void;
    destroy(): void;
  }
}
declare module 'foliate-js/overlayer.js' {
  export class Overlayer {
    constructor(...args: unknown[]): void;
    destroy(): void;
  }
}
