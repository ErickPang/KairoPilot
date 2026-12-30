import type { DragEvent } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { KAIRO_INVOKE } from '../../shared/ipc';
import { IconChevronDown, IconFolder, IconRefresh, IconSearch, IconX } from './Icons';
import { useTranslation } from '../hooks/useTranslation';

interface FileEntry {
  name: string;
  path: string;
  isDirectory: boolean;
}

interface TreeNode extends FileEntry {
  children?: TreeNode[];
  loaded: boolean;
  expanded: boolean;
}

function toTreeNode(entry: FileEntry): TreeNode {
  return {
    ...entry,
    loaded: false,
    expanded: false
  };
}

function buildInitialTree(rootPath: string): TreeNode {
  return {
    name: rootPath.split(/[/\\]/).pop() || rootPath,
    path: rootPath,
    isDirectory: true,
    loaded: false,
    expanded: false,
  };
}

async function loadChildren(nodePath: string): Promise<FileEntry[]> {
  const result = await window.kairo.invoke(KAIRO_INVOKE.systemListDirectory, nodePath);
  if (result && typeof result === 'object' && 'error' in result && typeof result.error === 'string' && result.error) throw new Error(result.error);
  if (result && typeof result === 'object' && 'children' in result) {
    return (result as { children: FileEntry[] }).children;
  }
  return [];
}

function getFileBadge(name: string, isDirectory: boolean): string {
  if (isDirectory) return '';
  const ext = name.split('.').pop()?.toLowerCase();
  return (ext || 'file').slice(0, 4).toUpperCase();
}

function updateTreeNode(node: TreeNode, targetPath: string, updater: (current: TreeNode) => TreeNode): TreeNode {
  if (node.path === targetPath) {
    return updater(node);
  }

  if (!node.children?.length) {
    return node;
  }

  return {
    ...node,
    children: node.children.map((child) => updateTreeNode(child, targetPath, updater))
  };
}

function countVisibleFiles(node: TreeNode | null): number {
  if (!node) {
    return 0;
  }

  if (!node.isDirectory) {
    return 1;
  }

  return (node.children ?? []).reduce((total, child) => total + countVisibleFiles(child), 0);
}

function TreeNodeItem({
  node,
  depth,
  selectedPath,
  loadingPaths,
  onToggle,
  onSelect,
  onReference
}: {
  node: TreeNode;
  depth: number;
  selectedPath: string | null;
  loadingPaths: Set<string>;
  onToggle: (node: TreeNode) => void;
  onSelect: (filePath: string) => void;
  onReference?: (path: string) => void;
}) {
  const { t } = useTranslation();
  const isSelected = selectedPath === node.path;
  const isLoading = loadingPaths.has(node.path);
  const indent = 12 + depth * 14;

  const handleClick = () => {
    if (node.isDirectory) {
      onToggle(node);
      return;
    }
    onSelect(node.path);
  };

  const handleDragStart = useCallback((e: DragEvent<HTMLDivElement>) => {
    if (node.isDirectory) return;
    e.dataTransfer.setData('text/plain', node.path);
    e.dataTransfer.effectAllowed = 'copy';
  }, [node.isDirectory, node.path]);

  return (
    <div>
      <div
        className={`file-browser-item ${node.isDirectory ? 'is-directory' : 'is-file'} ${isSelected ? 'active' : ''}`}
        style={{ paddingLeft: indent }}
        role="button" tabIndex={0}
        onKeyDown={(event) => { if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) { event.preventDefault(); handleClick(); } }}
        onClick={handleClick}
        onDragStart={handleDragStart}
        draggable={!node.isDirectory}
        title={node.path}
      >
        <span className={`file-browser-item-caret ${node.isDirectory ? 'is-visible' : ''} ${node.expanded ? 'is-open' : ''}`}>
          <IconChevronDown size={14} />
        </span>
        <span className={`file-browser-item-icon ${node.isDirectory ? 'is-folder' : 'is-file'}`}>
          {node.isDirectory ? <IconFolder size={14} /> : getFileBadge(node.name, false)}
        </span>
        <span className="file-browser-item-name">{node.name}</span>
        {onReference && <button type="button" className="file-browser-reference" title={t(node.isDirectory ? 'workbench.referenceDirectory' : 'filePreview.insertPath')} aria-label={`${t(node.isDirectory ? 'workbench.referenceDirectory' : 'filePreview.insertPath')}: ${node.name}`} onClick={(event) => { event.stopPropagation(); onReference(node.path); }}>+</button>}
        {isLoading && <span className="file-browser-item-meta">...</span>}
      </div>
      {node.isDirectory && node.expanded && node.children && (
        <div>
          {node.children.map((child) => (
            <TreeNodeItem
              key={child.path}
              node={child}
              depth={depth + 1}
              selectedPath={selectedPath}
              loadingPaths={loadingPaths}
              onToggle={onToggle}
              onSelect={onSelect}
              onReference={onReference}
            />
          ))}
        </div>
      )}
    </div>
  );
}

interface FileSearchResult {
  matches: FileEntry[];
  scanTruncated: boolean;
  resultsTruncated: boolean;
  unreadableDirectories: number;
}

export function FileBrowser({
  rootPath,
  onFileSelect,
  onReference,
}: {
  rootPath: string;
  onFileSelect?: (filePath: string) => void;
  onReference?: (path: string) => void;
}) {
  const { t } = useTranslation();
  const [root, setRoot] = useState<TreeNode | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState('');
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [loadingRoot, setLoadingRoot] = useState(false);
  const [loadingPaths, setLoadingPaths] = useState<Set<string>>(new Set());
  const requestVersion = useRef(0);
  const [searchRefresh, setSearchRefresh] = useState(0);
  const [searchState, setSearchState] = useState<{ key: string; data?: FileSearchResult; error?: string }>();
  const normalizedQuery = query.trim();
  const searchKey = JSON.stringify([rootPath, normalizedQuery, searchRefresh]);
  const search = searchState?.key === searchKey ? searchState : undefined;
  const isSearching = Boolean(normalizedQuery && !search?.data && !search?.error);

  useEffect(() => {
    if (!normalizedQuery || !rootPath) return;
    let current = true;
    const requestId = crypto.randomUUID();
    const timer = window.setTimeout(() => {
      void window.kairo.invoke(KAIRO_INVOKE.systemSearchFiles, { requestId, rootPath, query: normalizedQuery })
        .then(data => { if (current) setSearchState({ key: searchKey, data: data as FileSearchResult }); })
        .catch(reason => { if (current) setSearchState({ key: searchKey, error: String(reason) }); });
    }, 180);
    return () => {
      current = false;
      window.clearTimeout(timer);
      void window.kairo.invoke(KAIRO_INVOKE.systemCancelFileSearch, requestId).catch(() => undefined);
    };
  }, [normalizedQuery, rootPath, searchKey]);


  const loadRoot = useCallback(async () => {
    const version = ++requestVersion.current;
    setLoadingPaths(new Set());
    if (!rootPath) { setRoot(null); setError(null); setLoadingRoot(false); return; }
    setLoadingRoot(true);
    setError(null);
    setSelectedPath(null);
    const rootNode = buildInitialTree(rootPath);
    setRoot(rootNode);
    try {
      const entries = await loadChildren(rootPath);
      if (version !== requestVersion.current) return;
      setRoot({
        ...rootNode,
        children: entries.map(toTreeNode),
        loaded: true,
        expanded: true
      });
    } catch (err) {
      if (version === requestVersion.current) setError(err instanceof Error ? err.message : 'Failed to load');
    } finally {
      if (version === requestVersion.current) setLoadingRoot(false);
    }
  }, [rootPath]);

  useEffect(() => {
    void loadRoot();
    return () => { requestVersion.current += 1; };
  }, [loadRoot]);

  const handleToggle = useCallback(async (node: TreeNode) => {
    if (!node.isDirectory) {
      return;
    }

    if (node.loaded) {
      setRoot((prev) => (prev ? updateTreeNode(prev, node.path, (current) => ({ ...current, expanded: !current.expanded })) : prev));
      return;
    }

    const version = requestVersion.current;
    setLoadingPaths((prev) => new Set(prev).add(node.path));
    try {
      const entries = await loadChildren(node.path);
      if (version !== requestVersion.current) return;
      setRoot((prev) => (
        prev
          ? updateTreeNode(prev, node.path, (current) => ({
              ...current,
              children: entries.map(toTreeNode),
              loaded: true,
              expanded: true
            }))
          : prev
      ));
    } catch (err) {
      if (version === requestVersion.current) setError(err instanceof Error ? err.message : 'Failed to load');
    } finally {
      if (version === requestVersion.current) setLoadingPaths((prev) => {
        const next = new Set(prev);
        next.delete(node.path);
        return next;
      });
    }
  }, []);

  const handleSelect = useCallback(
    (filePath: string) => {
      setSelectedPath(filePath);
      onFileSelect?.(filePath);
    },
    [onFileSelect]
  );

  const visibleFileCount = normalizedQuery ? search?.data?.matches.length || 0 : countVisibleFiles(root);
  const rootName = useMemo(() => rootPath.split(/[/\\]/).pop() || rootPath, [rootPath]);

  if (error) {
    return (
      <div className="file-browser file-browser-shell">
        <div className="file-browser-header">
          <div>
            <div className="file-browser-title">{t('fileBrowser.title')}</div>
            <div className="file-browser-subtitle">{rootName}</div>
          </div>
        </div>
        <div className="file-browser-error">{error}</div>
      </div>
    );
  }

  return (
    <div className="file-browser file-browser-shell">
      <div className="file-browser-header">
        <div>
          <div className="file-browser-title">{t('fileBrowser.title')}</div>
          <div className="file-browser-subtitle">{rootName}</div>
        </div>
        <button
          type="button"
          className="file-browser-action"
          onClick={() => { void loadRoot(); setSearchRefresh(value => value + 1); }}
          title={t('fileBrowser.refresh')}
        >
          <IconRefresh size={14} />
        </button>
      </div>
      <div className="file-browser-toolbar">
        <div className="file-browser-search">
          <IconSearch size={14} />
          <input
            type="text"
            className="file-browser-search-input"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t('fileBrowser.searchPlaceholder')}
            maxLength={200}
          />
          {query && (
            <button
              type="button"
              className="file-browser-search-clear"
              onClick={() => setQuery('')}
              title={t('common.clear')}
            >
              <IconX size={12} />
            </button>
          )}
        </div>
        <div className="file-browser-summary">{visibleFileCount} {t('fileBrowser.resultsSuffix')}</div>
      </div>
      <div className="file-browser-tree">
        {normalizedQuery ? <>
          {isSearching && <div className="file-browser-empty-state" role="status">{t('fileBrowser.searching')}</div>}
          {search?.error && <div className="file-browser-error" role="alert">{search.error}</div>}
          {search?.data && <>
            {(search.data.scanTruncated || search.data.resultsTruncated || search.data.unreadableDirectories > 0) &&
              <div className="file-browser-empty-state" role="status">{t('fileBrowser.searchIncomplete')}</div>}
            {search.data.matches.map(file => <TreeNodeItem key={file.path} node={toTreeNode(file)} depth={0}
              selectedPath={selectedPath} loadingPaths={loadingPaths} onToggle={handleToggle} onSelect={handleSelect} onReference={onReference}/>)}
            {!search.data.matches.length && <div className="file-browser-empty-state">{t('fileBrowser.noMatches')}</div>}
          </>}
        </> : <>
        {loadingRoot && <div className="file-browser-empty-state">{t('fileBrowser.loading')}</div>}
        {!loadingRoot && root && (
          <TreeNodeItem
            node={root}
            depth={0}
            selectedPath={selectedPath}
            loadingPaths={loadingPaths}
            onToggle={handleToggle}
            onSelect={handleSelect}
            onReference={onReference}
          />
        )}
        {!loadingRoot && !root && <div className="file-browser-empty-state">{t('fileBrowser.noMatches')}</div>}
        </>}
      </div>
    </div>
  );
}
