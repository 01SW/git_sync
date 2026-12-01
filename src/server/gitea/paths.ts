import path from 'node:path';

/** Filesystem layout for one Gitea backup instance. */
export interface GiteaInstancePaths {
  root: string;
  repos: string;
  trash: string;
  logs: string;
  byName: string;
  manifest: string;
  knownHosts: string;
}

export function giteaRoot(dataDir: string): string {
  return path.join(dataDir, 'gitea');
}

export function instancePaths(dataDir: string, instanceId: number): GiteaInstancePaths {
  const root = path.join(giteaRoot(dataDir), String(instanceId));
  return {
    root,
    repos: path.join(root, 'repos'),
    trash: path.join(root, 'trash'),
    logs: path.join(root, 'logs'),
    byName: path.join(root, 'by-name'),
    manifest: path.join(root, 'manifest.json'),
    knownHosts: path.join(root, 'known_hosts'),
  };
}

export function repoPaths(paths: GiteaInstancePaths, remoteId: number): {
  repoDir: string;
  mirrorDir: string;
  meta: string;
} {
  const repoDir = path.join(paths.repos, String(remoteId));
  return {
    repoDir,
    mirrorDir: path.join(repoDir, 'mirror.git'),
    meta: path.join(repoDir, 'meta.json'),
  };
}

/** Ensure a path is contained in a root directory (defence against bad DB data). */
export function isInside(root: string, target: string): boolean {
  const resolvedRoot = path.resolve(root);
  const resolvedTarget = path.resolve(target);
  return resolvedTarget === resolvedRoot || resolvedTarget.startsWith(`${resolvedRoot}${path.sep}`);
}
