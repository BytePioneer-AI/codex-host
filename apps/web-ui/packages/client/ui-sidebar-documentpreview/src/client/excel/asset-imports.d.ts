/** Standalone Excel parser Worker asset URL (externalized from the main Excel chunk). */
declare module "*.ts?worker&url" {
  const workerAsset: string | (() => string);
  export default workerAsset;
}

/** FortuneSheet's stylesheet is scoped by the preview component. */
declare module "@fortune-sheet/react/dist/index.css?inline" {
  const source: string;
  export default source;
}
