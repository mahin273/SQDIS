import type { Octokit } from '@octokit/rest';
import { GitHubApiService } from './github-api.service';

describe('GitHubApiService', () => {
  let service: GitHubApiService;

  beforeEach(() => {
    service = new GitHubApiService();
  });

  describe('fetchRepositoryCodeFiles', () => {
    it('fetches filtered source blobs via Git Tree without downloading a tarball', async () => {
      const downloadTarballArchive = jest.fn();
      const getTree = jest.fn().mockResolvedValue({
        data: {
          truncated: false,
          tree: [
            { type: 'tree', path: 'src', sha: 'dir-1' },
            { type: 'blob', path: 'src/index.ts', sha: 'sha-1', size: 120 },
            { type: 'blob', path: 'src/utils/latest.ts', sha: 'sha-2', size: 240 },
            { type: 'blob', path: 'src/index.spec.ts', sha: 'sha-ignored-1', size: 100 },
            { type: 'blob', path: 'node_modules/pkg/index.js', sha: 'sha-ignored-2', size: 100 },
            { type: 'blob', path: 'tests/helper.ts', sha: 'sha-ignored-3', size: 100 },
            { type: 'blob', path: 'dist/bundle.min.js', sha: 'sha-ignored-4', size: 100 },
            { type: 'blob', path: 'src/huge.js', sha: 'sha-ignored-5', size: 600 * 1024 },
            { type: 'blob', path: 'README.md', sha: 'sha-ignored-6', size: 100 },
          ],
        },
      });
      const octokit = {
        rest: {
          repos: {
            get: jest.fn().mockResolvedValue({ data: { default_branch: 'main' } }),
            getBranch: jest.fn().mockResolvedValue({
              data: { commit: { commit: { tree: { sha: 'tree-sha-1' } } } },
            }),
            downloadTarballArchive,
          },
          git: {
            getTree,
            getBlob: jest.fn().mockImplementation(({ file_sha }: { file_sha: string }) =>
              Promise.resolve({
                data: {
                  content: Buffer.from(`content-for-${file_sha}`, 'utf8').toString('base64'),
                },
              }),
            ),
          },
        },
      } as unknown as Octokit;

      const files = await service.fetchRepositoryCodeFiles(octokit, 'acme', 'api', 10);

      expect(downloadTarballArchive).not.toHaveBeenCalled();
      expect(getTree).toHaveBeenCalledWith({
        owner: 'acme',
        repo: 'api',
        tree_sha: 'tree-sha-1',
        recursive: 'true',
      });
      expect(files).toEqual([
        { path: 'src/index.ts', content: 'content-for-sha-1' },
        { path: 'src/utils/latest.ts', content: 'content-for-sha-2' },
      ]);
    });

    it('respects maxFiles limit and skips failed blobs without aborting', async () => {
      const getBlob = jest.fn().mockImplementation(({ file_sha }: { file_sha: string }) => {
        if (file_sha === 'sha-a') {
          return Promise.reject(new Error('transient blob error'));
        }
        return Promise.resolve({
          data: { content: Buffer.from(`ok-${file_sha}`, 'utf8').toString('base64') },
        });
      });
      const octokit = {
        rest: {
          repos: {
            get: jest.fn().mockResolvedValue({ data: { default_branch: 'main' } }),
            getBranch: jest.fn().mockResolvedValue({
              data: { commit: { commit: { tree: { sha: 'tree-sha-2' } } } },
            }),
          },
          git: {
            getTree: jest.fn().mockResolvedValue({
              data: {
                truncated: true,
                tree: [
                  { type: 'blob', path: 'src/a.ts', sha: 'sha-a', size: 50 },
                  { type: 'blob', path: 'src/b.ts', sha: 'sha-b', size: 50 },
                  { type: 'blob', path: 'src/c.ts', sha: 'sha-c', size: 50 },
                ],
              },
            }),
            getBlob,
          },
        },
      } as unknown as Octokit;

      const files = await service.fetchRepositoryCodeFiles(octokit, 'acme', 'api', 2);

      expect(getBlob).toHaveBeenCalledTimes(2);
      expect(files).toEqual([{ path: 'src/b.ts', content: 'ok-sha-b' }]);
    });

    it('returns empty array immediately when maxFiles is zero or negative', async () => {
      const getRepo = jest.fn();
      const octokit = { rest: { repos: { get: getRepo } } } as unknown as Octokit;

      const files = await service.fetchRepositoryCodeFiles(octokit, 'acme', 'api', 0);

      expect(files).toEqual([]);
      expect(getRepo).not.toHaveBeenCalled();
    });

    it('returns empty array when tree lookup fails on an empty repository', async () => {
      const octokit = {
        rest: {
          repos: {
            get: jest.fn().mockResolvedValue({ data: { default_branch: 'main' } }),
            getBranch: jest.fn().mockRejectedValue(new Error('Branch not found')),
          },
        },
      } as unknown as Octokit;

      const files = await service.fetchRepositoryCodeFiles(octokit, 'acme', 'empty-repo');

      expect(files).toEqual([]);
    });
  });
});
