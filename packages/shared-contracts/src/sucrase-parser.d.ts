declare module "sucrase/dist/parser/index.js" {
  import type { File } from "sucrase/dist/types/parser/index.js";
  export function parse(
    input: string,
    isJSXEnabled: boolean,
    isTypeScriptEnabled: boolean,
    isFlowEnabled: boolean,
  ): File;
  const parser: {
    parse: typeof parse;
  };
  export default parser;
}

declare module "sucrase/dist/parser/tokenizer/index.js" {
  export const IdentifierRole: {
    readonly Access: 0;
    readonly ExportAccess: 1;
    readonly TopLevelDeclaration: 2;
    readonly FunctionScopedDeclaration: 3;
    readonly BlockScopedDeclaration: 4;
    readonly ObjectShorthandTopLevelDeclaration: 5;
    readonly ObjectShorthandFunctionScopedDeclaration: 6;
    readonly ObjectShorthandBlockScopedDeclaration: 7;
    readonly ObjectShorthand: 8;
    readonly ImportDeclaration: 9;
    readonly ObjectKey: 10;
    readonly ImportAccess: 11;
  };
  const tokenizer: {
    IdentifierRole: typeof IdentifierRole;
  };
  export default tokenizer;
}

declare module "sucrase/dist/parser/tokenizer/types.js" {
  export const TokenType: Record<string, number>;
  const types: {
    TokenType: typeof TokenType;
  };
  export default types;
}
