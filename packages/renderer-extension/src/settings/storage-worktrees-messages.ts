export interface StorageWorktreesMessages {
  readonly sectionTitle: string;
  readonly directoryTitle: string;
  readonly directoryHelpLabel: string;
  readonly directoryHelpLines: readonly string[];
  readonly directoryEnvOverrideBadge: string;
  readonly directoryEnvOverrideHint: string;
  readonly directoryCustomBadge: string;
  readonly directoryDefaultBadge: string;
  readonly openFolder: string;
  readonly copyPath: string;
  readonly copiedPath: string;
  readonly copyPathFailed: string;
  readonly folderNotFound: string;
  readonly openFolderFailed: string;
  readonly changeDir: string;
  readonly restoreDefault: string;
  readonly restoringDefault: string;
  readonly restoredDefault: string;
  readonly changeDialogTitle: string;
  readonly changeDialogDescription: string;
  readonly changeDialogPlaceholder: string;
  readonly changeDialogSave: string;
  readonly changeDialogSaving: string;
  readonly changeDialogSaved: string;
  readonly changeDialogCancel: string;
  readonly changeDialogInvalidPath: string;
  readonly worktreesTitle: string;
  readonly worktreesLoading: string;
  readonly worktreesEmpty: string;
  readonly worktreesUnavailable: string;
  readonly worktreesSummary: (count: number, sizeLabel: string | null) => string;
  readonly worktreesCleanableSummary: (count: number, sizeLabel: string | null) => string;
  readonly worktreesLegacyBadge: (count: number) => string;
  readonly worktreesSizing: string;
  readonly manageButton: string;
  readonly measureSizesButton: string;
  readonly measuringSizesButton: string;
  readonly remeasureSizesButton: string;
  readonly cleanAllButton: string;
  readonly cleaningButton: string;
  readonly cleanConfirmTitle: string;
  readonly cleanConfirmDetail: (
    cleanableCount: number,
    freedLabel: string | null,
    skippedCount: number,
  ) => string;
  readonly cleanConfirmKeepBranches: string;
  readonly cleanConfirmProceed: string;
  readonly cleanConfirmCancel: string;
  readonly cleanResultSuccess: (removedCount: number, freedLabel: string) => string;
  readonly cleanResultPartial: (
    removedCount: number,
    failedCount: number,
    freedLabel: string,
  ) => string;
  readonly cleanResultNone: string;
  readonly manageDialogTitle: string;
  readonly manageDialogRefresh: string;
  readonly manageDialogClose: string;
  readonly manageDialogEmpty: string;
  readonly manageRepoCount: (count: number) => string;
  readonly statusActive: string;
  readonly statusDirty: string;
  readonly statusCleanMerged: string;
  readonly statusClean: string;
  readonly badgeLegacy: string;
  readonly badgeRecent: string;
  readonly badgeDangling: string;
  readonly deleteButton: string;
  readonly deletingButton: string;
  readonly activeDeleteHint: string;
  readonly dirtyDeleteTitle: string;
  readonly dirtyDeleteDetail: (branchOrName: string) => string;
  readonly dirtyDeleteProceed: string;
  readonly dirtyDeleteCancel: string;
  readonly deleteSuccess: string;
  readonly deleteMultipleSuccess: (count: number) => string;
  readonly dataTitle: string;
  readonly dataLoading: string;
  readonly dataSummary: (dataSize: string, cacheSize: string | null) => string;
  readonly dataFastSummary: (cacheCount: number) => string;
  readonly dataNoCache: string;
  readonly meterWorktreesCleanable: (cleanable: string, total: string) => string;
  readonly meterCacheCleanable: (cache: string, total: string) => string;
  readonly cleanCacheButton: string;
  readonly cleaningCacheButton: string;
  readonly cleanCacheSuccess: (removedCount: number, freedLabel: string) => string;
  readonly cleanCachePartial: (
    removedCount: number,
    failedCount: number,
    freedLabel: string,
  ) => string;
  readonly cleanCacheNone: string;
  readonly operationFailed: string;
}

export const storageWorktreesEnglish: StorageWorktreesMessages =
  Object.freeze<StorageWorktreesMessages>({
    sectionTitle: "Storage & Worktrees",
    directoryTitle: "Worktree directory",
    directoryHelpLabel: "About managed worktree storage",
    directoryHelpLines: Object.freeze([
      "Stored outside ~/.codexhost by default so project dependencies don't bloat app data.",
      "Cross-disk repos stay on their own drive unless a custom path is set.",
      "Changes apply only to new worktrees; existing ones stay untouched.",
    ]),
    directoryEnvOverrideBadge: "CODEXHOST_WORKTREES_DIR",
    directoryEnvOverrideHint:
      "Managed by environment variable CODEXHOST_WORKTREES_DIR (read-only).",
    directoryCustomBadge: "Custom",
    directoryDefaultBadge: "Default",
    openFolder: "Open folder",
    copyPath: "Copy path",
    copiedPath: "Path copied to clipboard.",
    copyPathFailed: "Could not copy path.",
    folderNotFound: "Folder does not exist yet. It will be created on first worktree.",
    openFolderFailed: "Could not open folder.",
    changeDir: "Change…",
    restoreDefault: "Reset",
    restoringDefault: "Resetting…",
    restoredDefault: "Worktree directory reset to default.",
    changeDialogTitle: "Change worktree directory",
    changeDialogDescription:
      "Enter an absolute directory path for newly created worktrees. Existing worktrees stay in place.",
    changeDialogPlaceholder: "/path/to/codexhost-worktrees",
    changeDialogSave: "Save",
    changeDialogSaving: "Saving…",
    changeDialogSaved: "Worktree directory updated.",
    changeDialogCancel: "Cancel",
    changeDialogInvalidPath: "Enter a valid absolute directory path.",
    worktreesTitle: "Managed worktrees",
    worktreesLoading: "Scanning worktrees…",
    worktreesEmpty: "No managed worktrees",
    worktreesUnavailable: "Storage management is unavailable on this Host.",
    worktreesSummary: (count, sizeLabel) =>
      sizeLabel ? `${count} total · ${sizeLabel}` : `${count} total`,
    worktreesCleanableSummary: (count, sizeLabel) =>
      sizeLabel ? `${count} cleanable (${sizeLabel})` : `${count} cleanable`,
    worktreesLegacyBadge: (count) => `${count} legacy`,
    worktreesSizing: "Calculating sizes…",
    manageButton: "Manage…",
    measureSizesButton: "Measure space",
    measuringSizesButton: "Measuring…",
    remeasureSizesButton: "Recalculate",
    cleanAllButton: "Clean up",
    cleaningButton: "Cleaning…",
    cleanConfirmTitle: "Clean safe managed worktrees?",
    cleanConfirmDetail: (cleanableCount, freedLabel, skippedCount) => {
      const freed = freedLabel ? ` (~${freedLabel})` : "";
      const skipped =
        skippedCount > 0 ? ` ${skippedCount} active, dirty, or recent (<24h) will be skipped.` : "";
      return `Remove ${cleanableCount} clean worktree${cleanableCount === 1 ? "" : "s"}${freed}.${skipped}`;
    },
    cleanConfirmKeepBranches: "All local Git branches and commits are kept in the main repository.",
    cleanConfirmProceed: "Clean up",
    cleanConfirmCancel: "Cancel",
    cleanResultSuccess: (removedCount, freedLabel) =>
      `Removed ${removedCount} worktree${removedCount === 1 ? "" : "s"}, freed ${freedLabel}.`,
    cleanResultPartial: (removedCount, failedCount, freedLabel) =>
      `Removed ${removedCount} (${freedLabel} freed), ${failedCount} failed.`,
    cleanResultNone: "No safe worktrees to remove.",
    manageDialogTitle: "Managed worktrees",
    manageDialogRefresh: "Refresh",
    manageDialogClose: "Close",
    manageDialogEmpty:
      "No managed worktrees found across current, cross-volume, or legacy directories.",
    manageRepoCount: (count) => `${count}`,
    statusActive: "Active",
    statusDirty: "Uncommitted",
    statusCleanMerged: "Merged",
    statusClean: "Clean",
    badgeLegacy: "Legacy",
    badgeRecent: "<24h",
    badgeDangling: "Orphaned",
    deleteButton: "Remove",
    deletingButton: "Removing…",
    activeDeleteHint: "In use by an active session or process",
    dirtyDeleteTitle: "Remove worktree with uncommitted changes?",
    dirtyDeleteDetail: (branchOrName) =>
      `“${branchOrName}” has uncommitted or untracked changes. Removing it discards uncommitted working-tree files. Committed history and local Git branches stay in the main repository.`,
    dirtyDeleteProceed: "Remove anyway",
    dirtyDeleteCancel: "Cancel",
    deleteSuccess: "Worktree removed. Local Git branch kept.",
    deleteMultipleSuccess: (count) => `Removed ${count} worktrees. Local Git branches kept.`,
    dataTitle: "CodexHost data & cache",
    dataLoading: "Checking storage…",
    dataSummary: (dataSize, cacheSize) =>
      cacheSize
        ? `${dataSize} (excluding worktrees) · ${cacheSize} cleanable cache`
        : `${dataSize} (excluding worktrees)`,
    dataFastSummary: (cacheCount) =>
      cacheCount > 0
        ? `Excluding worktrees · ${cacheCount} cleanable cache item${cacheCount === 1 ? "" : "s"}`
        : "Excluding worktrees · No stale cache",
    dataNoCache: "No stale cache",
    meterWorktreesCleanable: (cleanable, total) => `Cleanable ${cleanable} of ${total}`,
    meterCacheCleanable: (cache, total) => `Cache ${cache} of ${total}`,
    cleanCacheButton: "Clear cache",
    cleaningCacheButton: "Clearing…",
    cleanCacheSuccess: (removedCount, freedLabel) =>
      `Cleared ${removedCount} cache item${removedCount === 1 ? "" : "s"}, freed ${freedLabel}.`,
    cleanCachePartial: (removedCount, failedCount, freedLabel) =>
      removedCount > 0
        ? `Cleared ${removedCount} (${freedLabel} freed), ${failedCount} failed.`
        : `Failed to clear ${failedCount} cache item${failedCount === 1 ? "" : "s"}.`,
    cleanCacheNone: "No stale cache to clear.",
    operationFailed: "Operation failed",
  });

export const storageWorktreesSpanish: StorageWorktreesMessages =
  Object.freeze<StorageWorktreesMessages>({
    sectionTitle: "Almacenamiento y Worktrees",
    directoryTitle: "Directorio de Worktrees",
    directoryHelpLabel: "Acerca del almacenamiento administrado de Worktrees",
    directoryHelpLines: Object.freeze([
      "Se guarda fuera de ~/.codexhost de forma predeterminada para que las dependencias del proyecto no inflen los datos de la aplicación.",
      "Los repositorios en otros discos permanecen en su propia unidad a menos que se configure una ruta personalizada.",
      "Los cambios solo se aplican a los nuevos Worktrees; los existentes permanecen intactos.",
    ]),
    directoryEnvOverrideBadge: "CODEXHOST_WORKTREES_DIR",
    directoryEnvOverrideHint:
      "Administrado por la variable de entorno CODEXHOST_WORKTREES_DIR (solo lectura).",
    directoryCustomBadge: "Personalizado",
    directoryDefaultBadge: "Predeterminado",
    openFolder: "Abrir carpeta",
    copyPath: "Copiar ruta",
    copiedPath: "Ruta copiada al portapapeles.",
    copyPathFailed: "No se pudo copiar la ruta.",
    folderNotFound: "La carpeta aún no existe. Se creará con el primer Worktree.",
    openFolderFailed: "No se pudo abrir la carpeta.",
    changeDir: "Cambiar…",
    restoreDefault: "Restablecer",
    restoringDefault: "Restableciendo…",
    restoredDefault: "Directorio de Worktrees restablecido al valor predeterminado.",
    changeDialogTitle: "Cambiar directorio de Worktrees",
    changeDialogDescription:
      "Ingresa una ruta de directorio absoluta para los Worktrees recién creados. Los Worktrees existentes permanecen en su lugar.",
    changeDialogPlaceholder: "/path/to/codexhost-worktrees",
    changeDialogSave: "Guardar",
    changeDialogSaving: "Guardando…",
    changeDialogSaved: "Directorio de Worktrees actualizado.",
    changeDialogCancel: "Cancelar",
    changeDialogInvalidPath: "Ingresa una ruta de directorio absoluta válida.",
    worktreesTitle: "Worktrees administrados",
    worktreesLoading: "Escaneando Worktrees…",
    worktreesEmpty: "No hay Worktrees administrados",
    worktreesUnavailable: "La administración de almacenamiento no está disponible en este Host.",
    worktreesSummary: (count, sizeLabel) =>
      sizeLabel ? `${count} en total · ${sizeLabel}` : `${count} en total`,
    worktreesCleanableSummary: (count, sizeLabel) =>
      sizeLabel ? `${count} limpiables (${sizeLabel})` : `${count} limpiables`,
    worktreesLegacyBadge: (count) => `${count} heredados`,
    worktreesSizing: "Calculando tamaños…",
    manageButton: "Administrar…",
    measureSizesButton: "Medir espacio",
    measuringSizesButton: "Midiendo…",
    remeasureSizesButton: "Recalcular",
    cleanAllButton: "Limpiar",
    cleaningButton: "Limpiando…",
    cleanConfirmTitle: "¿Eliminar los worktrees administrados que se pueden borrar sin riesgo?",
    cleanConfirmDetail: (cleanableCount, freedLabel, skippedCount) => {
      const freed = freedLabel ? ` (~${freedLabel})` : "";
      const skipped =
        skippedCount > 0
          ? ` Se omitirán los activos, los que tengan cambios y los creados hace menos de 24 h (en total: ${skippedCount}).`
          : "";
      return `Worktrees sin cambios que se eliminarán: ${cleanableCount}${freed}.${skipped}`;
    },
    cleanConfirmKeepBranches:
      "Todas las ramas y commits locales de Git se conservan en el repositorio principal.",
    cleanConfirmProceed: "Limpiar",
    cleanConfirmCancel: "Cancelar",
    cleanResultSuccess: (removedCount, freedLabel) =>
      `Worktrees eliminados: ${removedCount}. Espacio liberado: ${freedLabel}.`,
    cleanResultPartial: (removedCount, failedCount, freedLabel) =>
      `Se eliminaron ${removedCount} (${freedLabel} liberados); ${failedCount} con error.`,
    cleanResultNone: "No hay worktrees seguros para eliminar.",
    manageDialogTitle: "Worktrees administrados",
    manageDialogRefresh: "Actualizar",
    manageDialogClose: "Cerrar",
    manageDialogEmpty:
      "No se encontraron worktrees administrados en los directorios actuales, de otros volúmenes ni heredados.",
    manageRepoCount: (count) => `${count}`,
    statusActive: "Activo",
    statusDirty: "Sin confirmar",
    statusCleanMerged: "Fusionado",
    statusClean: "Limpio",
    badgeLegacy: "Heredado",
    badgeRecent: "<24h",
    badgeDangling: "Huérfano",
    deleteButton: "Eliminar",
    deletingButton: "Eliminando…",
    activeDeleteHint: "En uso por una sesión o proceso activo",
    dirtyDeleteTitle: "¿Eliminar el worktree con cambios sin confirmar?",
    dirtyDeleteDetail: (branchOrName) =>
      `«${branchOrName}» tiene cambios sin confirmar o archivos sin seguimiento. Al eliminarlo se perderán esos cambios y archivos. El historial de commits y las ramas locales de Git se conservarán en el repositorio principal.`,
    dirtyDeleteProceed: "Eliminar de todos modos",
    dirtyDeleteCancel: "Cancelar",
    deleteSuccess: "Worktree eliminado. Se conservó la rama local de Git.",
    deleteMultipleSuccess: (count) =>
      `Se eliminaron ${count} worktrees. Se conservaron las ramas locales de Git.`,
    dataTitle: "Datos y caché de CodexHost",
    dataLoading: "Comprobando almacenamiento…",
    dataSummary: (dataSize, cacheSize) =>
      cacheSize
        ? `${dataSize} (sin worktrees) · ${cacheSize} de caché para limpiar`
        : `${dataSize} (sin worktrees)`,
    dataFastSummary: (cacheCount) =>
      cacheCount > 0
        ? `Sin worktrees · ${cacheCount} elemento${cacheCount === 1 ? "" : "s"} de caché para limpiar`
        : "Sin worktrees · Sin caché obsoleta",
    dataNoCache: "Sin caché obsoleta",
    meterWorktreesCleanable: (cleanable, total) => `Para limpiar: ${cleanable} de ${total}`,
    meterCacheCleanable: (cache, total) => `Caché: ${cache} de ${total}`,
    cleanCacheButton: "Limpiar caché",
    cleaningCacheButton: "Limpiando…",
    cleanCacheSuccess: (removedCount, freedLabel) =>
      `Limpieza completada: ${removedCount} elemento${removedCount === 1 ? "" : "s"} de caché; espacio liberado: ${freedLabel}.`,
    cleanCachePartial: (removedCount, failedCount, freedLabel) =>
      removedCount > 0
        ? `Se limpiaron ${removedCount} (${freedLabel} liberados); ${failedCount} con error.`
        : `No se pudo limpiar: ${failedCount} elemento${failedCount === 1 ? "" : "s"} de caché.`,
    cleanCacheNone: "No hay caché obsoleta para limpiar.",
    operationFailed: "Error en la operación",
  });

export const storageWorktreesChinese: StorageWorktreesMessages =
  Object.freeze<StorageWorktreesMessages>({
    sectionTitle: "存储与 Worktrees",
    directoryTitle: "Worktree 目录",
    directoryHelpLabel: "了解托管 Worktree 存储目录",
    directoryHelpLines: Object.freeze([
      "默认独立存放在数据目录之外，避免项目依赖撑大 ~/.codexhost。",
      "跨盘仓库默认留在各自磁盘，自定义目录后会统一存放。",
      "更改路径仅对新建 Worktree 生效，不影响已有目录和会话。",
    ]),
    directoryEnvOverrideBadge: "CODEXHOST_WORKTREES_DIR",
    directoryEnvOverrideHint: "当前由环境变量 CODEXHOST_WORKTREES_DIR 接管，仅支持只读查看。",
    directoryCustomBadge: "自定义",
    directoryDefaultBadge: "默认",
    openFolder: "打开文件夹",
    copyPath: "复制路径",
    copiedPath: "已复制路径。",
    copyPathFailed: "复制路径失败。",
    folderNotFound: "目录尚未创建，将在首次创建 Worktree 时自动生成。",
    openFolderFailed: "打开文件夹失败。",
    changeDir: "更改…",
    restoreDefault: "恢复默认",
    restoringDefault: "恢复中…",
    restoredDefault: "已恢复默认 Worktree 目录。",
    changeDialogTitle: "更改 Worktree 目录",
    changeDialogDescription: "输入用于新建托管 Worktree 的绝对路径，已有目录保持原位不变。",
    changeDialogPlaceholder: "/path/to/codexhost-worktrees",
    changeDialogSave: "保存",
    changeDialogSaving: "保存中…",
    changeDialogSaved: "已更新 Worktree 目录。",
    changeDialogCancel: "取消",
    changeDialogInvalidPath: "请输入有效的绝对路径。",
    worktreesTitle: "托管 Worktrees",
    worktreesLoading: "正在扫描托管 Worktrees…",
    worktreesEmpty: "暂无托管 Worktree",
    worktreesUnavailable: "当前 Host 不支持存储管理。",
    worktreesSummary: (count, sizeLabel) =>
      sizeLabel ? `共 ${count} 个 · ${sizeLabel}` : `共 ${count} 个`,
    worktreesCleanableSummary: (count, sizeLabel) =>
      sizeLabel ? `可安全清理 ${count} 个（${sizeLabel}）` : `可安全清理 ${count} 个`,
    worktreesLegacyBadge: (count) => `含 ${count} 个旧目录`,
    worktreesSizing: "正在统计体积…",
    manageButton: "管理…",
    measureSizesButton: "统计空间",
    measuringSizesButton: "统计中…",
    remeasureSizesButton: "重新统计",
    cleanAllButton: "一键清理",
    cleaningButton: "清理中…",
    cleanConfirmTitle: "确认一键清理安全 Worktrees？",
    cleanConfirmDetail: (cleanableCount, freedLabel, skippedCount) => {
      const freed = freedLabel ? `，预计释放约 ${freedLabel}` : "";
      const skipped =
        skippedCount > 0
          ? `；自动跳过 ${skippedCount} 个使用中、含未提交改动或近 24 小时新建目录`
          : "";
      return `将清理 ${cleanableCount} 个干净的托管 Worktree${freed}${skipped}。`;
    },
    cleanConfirmKeepBranches: "保留所有本地 Git 分支与提交记录，仅移除工作区副本。",
    cleanConfirmProceed: "确认清理",
    cleanConfirmCancel: "取消",
    cleanResultSuccess: (removedCount, freedLabel) =>
      `已清理 ${removedCount} 个 Worktree，释放 ${freedLabel}。`,
    cleanResultPartial: (removedCount, failedCount, freedLabel) =>
      `已清理 ${removedCount} 个（释放 ${freedLabel}），${failedCount} 个失败。`,
    cleanResultNone: "当前没有可安全清理的 Worktree。",
    manageDialogTitle: "管理托管 Worktrees",
    manageDialogRefresh: "刷新",
    manageDialogClose: "关闭",
    manageDialogEmpty: "当前目录、跨盘池与历史旧目录中均未发现托管 Worktree。",
    manageRepoCount: (count) => `${count} 个`,
    statusActive: "使用中",
    statusDirty: "未提交改动",
    statusCleanMerged: "已合并",
    statusClean: "干净",
    badgeLegacy: "旧目录",
    badgeRecent: "24h 内",
    badgeDangling: "孤立目录",
    deleteButton: "删除",
    deletingButton: "删除中…",
    activeDeleteHint: "存在活跃会话或运行中进程，禁止删除",
    dirtyDeleteTitle: "删除含未提交改动的 Worktree？",
    dirtyDeleteDetail: (branchOrName) =>
      `「${branchOrName}」存在未提交或未跟踪改动。删除将丢弃该工作区未提交文件；已提交记录与本地 Git 分支仍保留在主仓库中。`,
    dirtyDeleteProceed: "仍要删除",
    dirtyDeleteCancel: "取消",
    deleteSuccess: "已删除 Worktree，本地 Git 分支已保留。",
    deleteMultipleSuccess: (count) => `已删除 ${count} 个 Worktree，本地 Git 分支已保留。`,
    dataTitle: "CodexHost 数据与缓存",
    dataLoading: "正在统计数据目录…",
    dataSummary: (dataSize, cacheSize) =>
      cacheSize
        ? `${dataSize}（不含 Worktrees）· 可清理缓存 ${cacheSize}`
        : `${dataSize}（不含 Worktrees）`,
    dataFastSummary: (cacheCount) =>
      cacheCount > 0
        ? `不含 Worktrees · 发现 ${cacheCount} 项可清理缓存`
        : "不含 Worktrees · 暂无可清理缓存",
    dataNoCache: "暂无可清理缓存",
    meterWorktreesCleanable: (cleanable, total) => `可安全清理 ${cleanable} / 共 ${total}`,
    meterCacheCleanable: (cache, total) => `可清理缓存 ${cache} / 自身 ${total}`,
    cleanCacheButton: "清理缓存",
    cleaningCacheButton: "清理中…",
    cleanCacheSuccess: (removedCount, freedLabel) =>
      `已清理 ${removedCount} 项缓存，释放 ${freedLabel}。`,
    cleanCachePartial: (removedCount, failedCount, freedLabel) =>
      removedCount > 0
        ? `已清理 ${removedCount} 项（释放 ${freedLabel}），${failedCount} 项失败。`
        : `清理失败，${failedCount} 项无法删除。`,
    cleanCacheNone: "暂无可清理的旧缓存。",
    operationFailed: "操作失败",
  });
