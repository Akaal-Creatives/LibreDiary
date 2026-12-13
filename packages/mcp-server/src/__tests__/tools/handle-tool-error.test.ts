import { describe, it, expect, vi } from 'vitest';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { handleToolError, registerFileTools, registerPageTools } from '../../tools/index.js';
import { createMockClient, createMockServer, findTool } from '../helpers.js';
import { LibreDiaryApiError } from '../../client/api-client.js';

describe('handleToolError', () => {
  describe('with LibreDiaryApiError', () => {
    it('should return isError: true', () => {
      const error = new LibreDiaryApiError(404, 'PAGE_NOT_FOUND', 'Page not found');
      const result = handleToolError(error);

      expect(result.isError).toBe(true);
    });

    it('should include error code in response', () => {
      const error = new LibreDiaryApiError(404, 'PAGE_NOT_FOUND', 'Page not found');
      const result = handleToolError(error);
      const parsed = JSON.parse(result.content[0]!.text);

      expect(parsed.error).toBe('PAGE_NOT_FOUND');
    });

    it('should include message in response', () => {
      const error = new LibreDiaryApiError(404, 'PAGE_NOT_FOUND', 'Page not found');
      const result = handleToolError(error);
      const parsed = JSON.parse(result.content[0]!.text);

      expect(parsed.message).toBe('Page not found');
    });

    it('should include status in response', () => {
      const error = new LibreDiaryApiError(404, 'PAGE_NOT_FOUND', 'Page not found');
      const result = handleToolError(error);
      const parsed = JSON.parse(result.content[0]!.text);

      expect(parsed.status).toBe(404);
    });

    it('should include details when present', () => {
      const details = { title: ['Required'] };
      const error = new LibreDiaryApiError(400, 'VALIDATION_ERROR', 'Invalid', details);
      const result = handleToolError(error);
      const parsed = JSON.parse(result.content[0]!.text);

      expect(parsed.details).toEqual(details);
    });

    it('should omit details when not present', () => {
      const error = new LibreDiaryApiError(404, 'NOT_FOUND', 'Not found');
      const result = handleToolError(error);
      const parsed = JSON.parse(result.content[0]!.text);

      expect(parsed).not.toHaveProperty('details');
    });

    it('should return single text content item', () => {
      const error = new LibreDiaryApiError(404, 'NOT_FOUND', 'Not found');
      const result = handleToolError(error);

      expect(result.content).toHaveLength(1);
      expect(result.content[0]!.type).toBe('text');
    });
  });

  describe('with standard Error', () => {
    it('should return isError: true', () => {
      const result = handleToolError(new Error('Network failure'));
      expect(result.isError).toBe(true);
    });

    it('should include the error message', () => {
      const result = handleToolError(new Error('Network failure'));
      const parsed = JSON.parse(result.content[0]!.text);

      expect(parsed.error).toBe('Network failure');
    });

    it('should return single text content item', () => {
      const result = handleToolError(new Error('test'));

      expect(result.content).toHaveLength(1);
      expect(result.content[0]!.type).toBe('text');
    });
  });

  describe('with unknown error types', () => {
    it('should handle string errors', () => {
      const result = handleToolError('something broke');
      const parsed = JSON.parse(result.content[0]!.text);

      expect(parsed.error).toBe('An unexpected error occurred');
      expect(result.isError).toBe(true);
    });

    it('should handle null', () => {
      const result = handleToolError(null);
      const parsed = JSON.parse(result.content[0]!.text);

      expect(parsed.error).toBe('An unexpected error occurred');
    });

    it('should handle undefined', () => {
      const result = handleToolError(undefined);
      const parsed = JSON.parse(result.content[0]!.text);

      expect(parsed.error).toBe('An unexpected error occurred');
    });

    it('should handle number errors', () => {
      const result = handleToolError(42);
      const parsed = JSON.parse(result.content[0]!.text);

      expect(parsed.error).toBe('An unexpected error occurred');
    });
  });

  describe('response format', () => {
    it('should produce valid JSON', () => {
      const error = new LibreDiaryApiError(500, 'SERVER_ERROR', 'Internal error');
      const result = handleToolError(error);

      expect(() => JSON.parse(result.content[0]!.text)).not.toThrow();
    });

    it('should produce pretty-printed JSON', () => {
      const error = new LibreDiaryApiError(500, 'SERVER_ERROR', 'Internal error');
      const result = handleToolError(error);

      expect(result.content[0]!.text).toContain('\n');
    });
  });
});

describe('a page the token owner can only view', () => {
  const readOnly = new LibreDiaryApiError(403, 'PAGE_READ_ONLY', 'Forbidden');

  it('is reported in plain words', () => {
    const body = JSON.parse(handleToolError(readOnly).content[0]!.text);

    expect(body).toEqual({
      error: 'PAGE_READ_ONLY',
      message: 'you can view this page but not change it',
      status: 403,
    });
  });

  it.each([
    ['pages_update', { pageId: 'p1', title: 'x' }, 'orgPatch'],
    ['pages_trash', { pageId: 'p1' }, 'orgDelete'],
    ['pages_move', { pageId: 'p1', position: 1 }, 'orgPost'],
    ['pages_restore', { pageId: 'p1' }, 'orgPost'],
    ['trash_delete_permanent', { pageId: 'p1' }, 'orgDelete'],
    ['files_delete', { fileId: 'f1' }, 'orgDelete'],
  ] as const)('%s reports it', async (name, args, method) => {
    const { server, tools } = createMockServer();
    const client = createMockClient();
    registerPageTools(server as unknown as McpServer, client);
    registerFileTools(server as unknown as McpServer, client);
    vi.mocked(client[method]).mockRejectedValueOnce(readOnly);

    const result = (await findTool(tools, name).handler(args, {})) as ReturnType<
      typeof handleToolError
    >;

    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain('you can view this page but not change it');
  });
});

describe('a page body save that is refused', () => {
  const update = async (args: Record<string, unknown>, refusal: LibreDiaryApiError) => {
    const { server, tools } = createMockServer();
    const client = createMockClient();
    registerPageTools(server as unknown as McpServer, client);
    vi.mocked(client.orgPatch).mockRejectedValueOnce(refusal);
    const result = (await findTool(tools, 'pages_update').handler(args, {})) as ReturnType<
      typeof handleToolError
    >;
    return { result, client };
  };

  it('says that the page changed, and offers no revision to retry with', async () => {
    const refusal = new LibreDiaryApiError(409, 'CONTENT_CHANGED', 'x', { contentRevision: 9 });

    const { result, client } = await update(
      { pageId: 'p1', htmlContent: '<p>a</p>', expectedRevision: 3 },
      refusal
    );

    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0]!.text)).toEqual({
      error: 'CONTENT_CHANGED',
      message: 'the page changed since you read it; read it again. Nothing was saved',
      status: 409,
    });
    expect(client.orgPatch).toHaveBeenCalledTimes(1);
    // The tool asks the organisation (LD-20.1), but never reads the page again
    expect(client.orgGet).not.toHaveBeenCalledWith(expect.stringContaining('/pages'));
  });

  it('says how to send the revision, and never reads it for the caller', async () => {
    const refusal = new LibreDiaryApiError(428, 'REVISION_REQUIRED', 'x');

    const { result, client } = await update({ pageId: 'p1', htmlContent: '<p>a</p>' }, refusal);

    expect(result.content[0]!.text).toContain('contentRevision');
    expect(result.content[0]!.text).toContain('Nothing was saved');
    expect(client.orgPatch).toHaveBeenCalledWith('/pages/p1', { htmlContent: '<p>a</p>' });
    // The tool asks the organisation (LD-20.1), but never reads the page again
    expect(client.orgGet).not.toHaveBeenCalledWith(expect.stringContaining('/pages'));
  });
});

describe('a write to a page that is open for live editing', () => {
  it.each([
    ['PAGE_NOT_SYNCED', 409, 'the page is not open for live editing under that history'],
    [
      'CONTENT_NOT_ENCRYPTED',
      422,
      'the workspace is end-to-end encrypted; MCP tools cannot write page content there. Nothing was saved',
    ],
    [
      'INCOMING_COPY_TOO_LARGE',
      413,
      'the text is too large for a page that is open for live editing. Nothing was saved',
    ],
    [
      'TOO_MANY_INCOMING_COPIES',
      409,
      'too many texts already wait for this page; a member must settle them. Nothing was saved',
    ],
  ])('%s is reported in plain words', (code, status, message) => {
    const body = JSON.parse(
      handleToolError(new LibreDiaryApiError(status, code, 'server wording')).content[0]!.text
    );

    expect(body).toEqual({ error: code, message, status });
  });
});
