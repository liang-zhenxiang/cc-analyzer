import { useEffect, useId, useRef, useState } from "react";
import { Button } from "../../components/Button";
import type { Bridges } from "../../api/types";
import {
  cacheFiles,
  clearLocalCache,
  formatBytes,
  readLocalDataUsage,
  type ArchiveUsage,
  type LocalCacheFile,
  type LocalDataUsage
} from "./localData";
import styles from "./LocalDataSection.module.css";

/**
 * 设置 →「数据与阈值」→ 本地数据（Issue #510）。
 *
 * 每项只显示文件名（不显示绝对路径），打开面板时读一次占用，不轮询。
 * 三个缓存提供「清理」：第一下只把按钮变成行内二次确认，确认后才写回空缓存；
 * 归档只展示、不提供删除入口——原始日志与归档副本永远不在这里被删除。
 */
export function LocalDataSection({ bridges }: { bridges: Bridges }) {
  const titleId = useId();
  const [usage, setUsage] = useState<LocalDataUsage | null>(null);
  const [loading, setLoading] = useState(true);
  const [recounting, setRecounting] = useState(false);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [clearing, setClearing] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    void readLocalDataUsage(bridges).then((next) => {
      if (cancelled) return;
      setUsage(next);
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [bridges]);

  async function recount() {
    if (recounting) return;
    setRecounting(true);
    setError(null);
    try {
      setUsage(await readLocalDataUsage(bridges));
    } finally {
      setRecounting(false);
    }
  }

  async function confirmClear(file: LocalCacheFile) {
    if (clearing) return;
    setClearing(file.id);
    setError(null);
    setNotice(null);
    const result = await clearLocalCache(bridges, file.id);
    if (!result.ok) {
      setClearing(null);
      setConfirming(null);
      setError(result.error);
      return;
    }
    try {
      const next = await readLocalDataUsage(bridges);
      // 清理成功即视为空缓存：即便宿主端的写/读时序让 stat 短暂看到旧大小，
      // 界面也如实显示「不存在」，直到下一次真实扫描重建。
      setUsage({
        ...next,
        caches: next.caches.map((cache) =>
          cache.id === file.id ? { ...cache, bytes: null } : cache
        )
      });
      setNotice(`已清理「${file.label}」，下次扫描 / 启动时会重建。`);
    } finally {
      setClearing(null);
      setConfirming(null);
    }
  }

  const files = usage?.caches ?? cacheFiles().map((file) => ({ ...file, bytes: null }));
  const archive: ArchiveUsage = usage?.archive ?? { bytes: 0, files: 0, exists: false };

  return (
    <section className={styles.section} aria-labelledby={titleId}>
      <div className={styles.sectionHead}>
        <h4 id={titleId} className={styles.sectionTitle}>
          本地数据
        </h4>
        <Button
          type="button"
          className={styles.smallButton}
          disabled={loading || recounting}
          aria-busy={recounting || undefined}
          onClick={() => void recount()}
        >
          {recounting ? "统计中…" : "重新统计"}
        </Button>
      </div>
      <p className={styles.note}>
        缓存是可再生的：清理后下次扫描重建；不动原始日志与归档副本。
      </p>
      <ul className={styles.list} aria-labelledby={titleId}>
        {files.map((file) => (
          <CacheRow
            key={file.id}
            file={file}
            bytes={file.bytes}
            loading={loading}
            busy={clearing !== null}
            confirming={confirming === file.id}
            clearing={clearing === file.id}
            onAsk={() => {
              setNotice(null);
              setError(null);
              setConfirming(file.id);
            }}
            onCancel={() => setConfirming(null)}
            onConfirm={() => void confirmClear(file)}
          />
        ))}
        <ArchiveRow archive={archive} loading={loading} />
      </ul>
      <p className={styles.hint}>归档副本不会在这里删除，缓存清理也不会影响归档。</p>
      {notice ? (
        <p className={styles.status} role="status" aria-live="polite" data-probe="local-data-status">
          {notice}
        </p>
      ) : null}
      {error ? (
        <p className={styles.alert} role="alert" data-probe="local-data-error">
          {error}
        </p>
      ) : null}
    </section>
  );
}

function CacheRow({
  file,
  bytes,
  loading,
  busy,
  confirming,
  clearing,
  onAsk,
  onCancel,
  onConfirm
}: {
  file: LocalCacheFile;
  bytes: number | null;
  loading: boolean;
  busy: boolean;
  confirming: boolean;
  clearing: boolean;
  onAsk: () => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const nameId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);
  const wasConfirming = useRef(confirming);

  // 进入确认时把焦点放到「确认」，取消 / 结束后还给「清理」——键盘用户不会
  // 因为按钮被替换而掉回 body。
  useEffect(() => {
    if (confirming) {
      confirmRef.current?.focus();
    } else if (wasConfirming.current) {
      triggerRef.current?.focus();
    }
    wasConfirming.current = confirming;
  }, [confirming]);

  const usageText = loading ? "读取中…" : bytes === null ? "不存在" : formatBytes(bytes);

  return (
    <li className={styles.row} data-probe={`local-data-cache-${file.id}`}>
      <div className={styles.rowMain}>
        <div className={styles.info}>
          <span className={styles.name} id={nameId}>
            {file.label}
          </span>
          <span className={styles.fileName}>{file.fileName}</span>
        </div>
        <div className={styles.aside}>
          <span className={styles.usage}>{usageText}</span>
          {confirming ? null : (
            <Button
              ref={triggerRef}
              type="button"
              className={styles.smallButton}
              disabled={busy}
              aria-describedby={nameId}
              onClick={onAsk}
            >
              清理
            </Button>
          )}
        </div>
      </div>
      {confirming ? (
        <div
          className={styles.confirmRow}
          role="group"
          aria-label={`确认清理${file.label}`}
          onKeyDown={(event) => {
            if (event.key === "Escape" && !clearing) {
              event.preventDefault();
              event.stopPropagation();
              onCancel();
            }
          }}
        >
          <span className={styles.confirmText}>确认清理？</span>
          <div className={styles.confirmActions}>
            <Button
              ref={confirmRef}
              type="button"
              variant="danger"
              className={styles.smallButton}
              disabled={clearing}
              aria-busy={clearing || undefined}
              onClick={onConfirm}
            >
              {clearing ? "清理中…" : "确认"}
            </Button>
            <Button
              type="button"
              className={styles.smallButton}
              disabled={clearing}
              onClick={onCancel}
            >
              取消
            </Button>
          </div>
        </div>
      ) : null}
    </li>
  );
}

function ArchiveRow({ archive, loading }: { archive: ArchiveUsage; loading: boolean }) {
  let text: string;
  if (loading) text = "读取中…";
  else if (!archive.exists || archive.files === 0) text = "尚未归档";
  else text = `${archive.files.toLocaleString("en-US")} 个文件 · ${formatBytes(archive.bytes)}`;

  return (
    <li className={styles.row} data-probe="local-data-archive">
      <div className={styles.rowMain}>
        <div className={styles.info}>
          <span className={styles.name}>本地归档</span>
          <span className={styles.fileName}>archive/</span>
        </div>
        <div className={styles.aside}>
          <span className={styles.usage}>{text}</span>
        </div>
      </div>
    </li>
  );
}
