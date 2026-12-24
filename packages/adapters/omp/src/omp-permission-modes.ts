import {
  harnessPermissionModeCatalogSchema,
  harnessPermissionModeIdSchema,
  type HarnessPermissionModeCatalog,
  type HarnessPermissionModeId,
} from "@codexhost/shared-contracts";

export type OmpPermissionMode = "always-ask" | "write" | "yolo";

const nativePermissionModes = new Set<OmpPermissionMode>(["always-ask", "write", "yolo"]);

export const OMP_DEFAULT_PERMISSION_MODE_ID = harnessPermissionModeIdSchema.parse("yolo");

export const OMP_PERMISSION_MODE_CATALOG: HarnessPermissionModeCatalog =
  harnessPermissionModeCatalogSchema.parse({
    modes: [
      {
        id: "always-ask",
        label: "Always ask",
        localizations: {
          es: {
            label: "Preguntar siempre",
            description:
              "Permite lecturas automáticamente; pregunta antes de escribir o ejecutar acciones.",
          },
          "zh-CN": { label: "始终询问", description: "自动允许读取；写入或执行操作前询问。" },
        },
        description: "Automatically allow reads and ask before write or execution actions.",
      },
      {
        id: "write",
        label: "Write",
        localizations: {
          es: {
            label: "Escritura",
            description:
              "Permite lecturas y escrituras automáticamente; pregunta antes de ejecutar acciones.",
          },
          "zh-CN": { label: "写入", description: "自动允许读取和写入；执行操作前询问。" },
        },
        description: "Automatically allow reads and writes; ask before execution actions.",
      },
      {
        id: "yolo",
        label: "Full access",
        localizations: {
          es: {
            label: "Acceso total",
            description: "Ejecuta todas las acciones de herramientas sin pedir aprobación.",
          },
          "zh-CN": { label: "完全访问", description: "无需批准提示即可运行所有工具操作。" },
        },
        description: "Run all tool actions without approval prompts.",
        dangerous: true,
      },
    ],
    defaultModeId: OMP_DEFAULT_PERMISSION_MODE_ID,
  });

export function decodeOmpPermissionModeId(
  permissionModeId: HarnessPermissionModeId,
): OmpPermissionMode {
  const parsed = harnessPermissionModeIdSchema.parse(permissionModeId);
  if (!nativePermissionModes.has(parsed as OmpPermissionMode)) {
    throw new Error(`Unsupported OMP Permission Mode '${parsed}'`);
  }
  return parsed as OmpPermissionMode;
}

export function encodeOmpPermissionModeId(mode: OmpPermissionMode): HarnessPermissionModeId {
  return harnessPermissionModeIdSchema.parse(mode);
}
