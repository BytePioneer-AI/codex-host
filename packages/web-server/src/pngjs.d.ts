declare module "pngjs" {
  export interface PngSyncReadOptions {
    skipRescale?: boolean;
    checkCRC?: boolean;
  }

  export interface PngSyncWriteOptions {
    width?: number;
    height?: number;
    bitDepth?: 8 | 16;
    colorType?: 0 | 2 | 4 | 6;
    inputColorType?: 0 | 2 | 4 | 6;
    inputHasAlpha?: boolean;
    filterType?: -1 | 0 | 1 | 2 | 3 | 4 | number[];
    deflateLevel?: number;
    deflateStrategy?: number;
    deflateChunkSize?: number;
  }

  export interface PngMetadata {
    width: number;
    height: number;
    depth: number;
    interlace: boolean;
    palette: boolean;
    color: boolean;
    alpha: boolean;
    bpp: number;
    colorType: number;
    data: Buffer;
    gamma: number;
  }

  export class PNG {
    width: number;
    height: number;
    data: Buffer;
    constructor(options?: { width?: number; height?: number; fill?: boolean });
    static sync: {
      read(buffer: Buffer | Uint8Array, options?: PngSyncReadOptions): PngMetadata;
      write(png: Pick<PNG, "width" | "height" | "data">, options?: PngSyncWriteOptions): Buffer;
    };
  }
}
