// Tool definitions exposed over MCP. Read-only by design except mkdir/upload/delete:
// delete goes to the recycle bin (restorable); move/rename are still deliberately absent.
import { ApiError } from './api.js';
import { remintPcSession } from './session.js';

const folderArgs = {
  folderId: {
    type: 'string',
    description: "目录 id。根目录为 -11；与 path 二选一，path 优先。",
  },
  path: {
    type: 'string',
    description: "云端目录路径，如 \"AI报表产出/_接力盘点_2026-11-20\"（首尾斜杠任意）。",
  },
};

async function resolveFolder(client, { folderId, path }) {
  if (path && String(path).trim()) {
    const resolved = await client.resolvePath(path);
    return resolved.folderId;
  }
  return folderId != null && String(folderId).trim() ? String(folderId) : '-11';
}

// limit 显式传了但不是正整数就直接报错，不静默回退默认值（调用方传错参数时
// 得到"看似成功"的结果是最难查的故障）。
function limitOf(raw, fallback, max) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    throw new ApiError(`limit 必须是正整数（收到 ${JSON.stringify(raw)}）`, { code: 'InvalidArgument' });
  }
  return Math.min(Math.floor(n), max);
}

export const tools = [
  {
    name: 'cloud189_list',
    description:
      '列出天翼云盘某个目录下的子目录与文件（包含 id、名称、大小、修改时间）。不传参数则列根目录。',
    inputSchema: {
      type: 'object',
      properties: {
        ...folderArgs,
        limit: { type: 'integer', minimum: 1, maximum: 1000, default: 200, description: '最多返回多少个条目' },
      },
      additionalProperties: false,
    },
    async handler(client, args) {
      const folderId = await resolveFolder(client, args);
      const listing = await client.listFolder(folderId);
      const limit = limitOf(args.limit, 200, 1000);
      const folders = listing.folders.slice(0, limit);
      const files = listing.files.slice(0, limit);
      const truncated = listing.folders.length > folders.length || listing.files.length > files.length;
      const lines = [
        // 头部只报"实际返回"的条数，截断时另起一行说明总数，不再说谎
        `目录 ${folderId}：${folders.length} 个子目录、${files.length} 个文件`,
        ...folders.map((f) => `[目录] ${f.name}\tid=${f.id}\t${f.fileCount != null ? f.fileCount + ' 项' : ''}`),
        ...files.map((f) => `[文件] ${f.name}\tid=${f.id}\t${f.size} B\t${f.modified || ''}`),
      ];
      if (truncated) {
        lines.push(`（服务端实际共 ${listing.folders.length} 个子目录、${listing.files.length} 个文件，已截断至 ${limit}；structured.truncated=true，需要更多请缩小范围或用 search）`);
      }
      return {
        text: lines.join('\n'),
        structured: { folderId, folders, files, truncated },
      };
    },
  },
  {
    name: 'cloud189_search',
    description: '在天翼云盘内按文件名关键词搜索（在指定目录及其子孙中搜）。',
    inputSchema: {
      type: 'object',
      properties: {
        keyword: { type: 'string', description: '文件名关键词，支持部分匹配' },
        ...folderArgs,
        limit: { type: 'integer', minimum: 1, maximum: 500, default: 50 },
      },
      required: ['keyword'],
      additionalProperties: false,
    },
    async handler(client, args) {
      const folderId = await resolveFolder(client, args);
      const limit = limitOf(args.limit, 50, 500);
      const result = await client.search(args.keyword, { folderId, limit });
      const lines = [
        `关键词“${result.keyword}”：${result.files.length} 个文件、${result.folders.length} 个目录` +
          (result.total != null ? `（服务端计数 ${result.total}）` : ''),
        ...result.folders.map((f) => `[目录] ${f.name}\tid=${f.id}`),
        ...result.files.map((f) => `[文件] ${f.name}\tid=${f.id}\t${f.size} B`),
      ];
      return { text: lines.join('\n'), structured: result };
    },
  },
  {
    name: 'cloud189_download_link',
    description:
      '为单个文件获取临时下载直链（签名地址短时有效），不下载文件本身。传 saveToFile 时把直链写进本机文件（绕过聊天通道对 token 的脱敏，手机/他机复制链接用这个）。',
    inputSchema: {
      type: 'object',
      properties: {
        fileId: { type: 'string', description: '文件 id，从 cloud189_list / cloud189_search 获取' },
        saveToFile: { type: 'string', description: '直链写入的本机文件绝对路径（可选；聊天通道会脱敏 token，用这个参数把链接存文件里拿）' },
      },
      required: ['fileId'],
      additionalProperties: false,
    },
    async handler(client, args) {
      const result = await client.downloadUrl(args.fileId);
      let text = `下载直链（${result.host}）：\n${result.url}\n${result.note}`;
      let structured = result;
      if (args.saveToFile && String(args.saveToFile).trim()) {
        const { writeFileSync } = await import('node:fs');
        const target = String(args.saveToFile).trim();
        writeFileSync(target, `${result.url}\n`, 'utf8');
        text += `\n已存到本机文件：${target}（直链在文件第一行）`;
        structured = { ...result, savedTo: target };
      }
      return { text, structured };
    },
  },
  {
    name: 'cloud189_upload',
    description:
      '上传本机文件到云端目录（三步签名上传，支持秒传；同名文件会新建副本，不覆盖不删除）。支持单文件（localPath）或批量（files 数组），目标目录可用 parentId 或 path 直接指定。',
    inputSchema: {
      type: 'object',
      properties: {
        localPath: { type: 'string', description: '本机文件绝对路径（与 files 二选一）' },
        files: {
          type: 'array',
          description: '批量上传：每项 { localPath, remoteName? }，与 localPath 二选一；逐项返回结果，单个失败不影响其余',
          items: {
            type: 'object',
            properties: {
              localPath: { type: 'string', description: '本机文件绝对路径' },
              remoteName: { type: 'string', description: '云端文件名（可选，默认用本地文件名）' },
            },
            required: ['localPath'],
            additionalProperties: false,
          },
        },
        parentId: { type: 'string', description: '目标目录 id，默认 -11（根目录）；与 path 二选一，path 优先' },
        path: { type: 'string', description: '云端目标目录路径，如 "AI报表产出/周报"（首尾斜杠任意），省一次 resolvePath 往返' },
        remoteName: { type: 'string', description: '云端文件名（单文件模式），默认用本地文件名' },
      },
      required: [],
      additionalProperties: false,
    },
    async handler(client, args) {
      const folderId = await resolveFolder(client, args);
      const items =
        Array.isArray(args.files) && args.files.length
          ? args.files
          : args.localPath
            ? [{ localPath: args.localPath, remoteName: args.remoteName }]
            : [];
      if (!items.length || items.some((it) => !it || !String(it.localPath || '').trim())) {
        throw new ApiError('localPath 或 files 必须提供（files 每项需含 localPath）', { code: 'InvalidArgument' });
      }
      const results = [];
      for (const item of items) {
        try {
          results.push(await client.upload(item.localPath, {
            parentId: folderId,
            remoteName: item.remoteName,
          }));
        } catch (error) {
          results.push({ localPath: item.localPath, error: String(error.code || error.message || error) });
        }
      }
      const ok = results.filter((r) => !r.error);
      const failed = results.filter((r) => r.error);
      const lines = ok.map(
        (r) =>
          `${r.mode}完成：${r.name}（${r.size} B，md5 ${r.md5}）\n远端 fileId=${r.fileId || '<未返回>'}，父目录 ${r.parentId}`
      );
      if (failed.length) {
        lines.push(`失败 ${failed.length}/${results.length} 个：\n${failed.map((r) => `- ${r.localPath}：${r.error}`).join('\n')}`);
      }
      return { text: lines.join('\n'), structured: { parentId: folderId, results } };
    },
  },
  {
    name: 'cloud189_mkdir',
    description:
      '在云端创建目录（需要网页 cookie 通道；网页会话失效时返回明确的登录提示，而不是默默失败）。',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '新目录名' },
        parentId: { type: 'string', description: '父目录 id，默认 -11（根目录）' },
      },
      required: ['name'],
      additionalProperties: false,
    },
    async handler(client, args) {
      const result = await client.mkdir(args.name, {
        parentId: args.parentId != null ? String(args.parentId) : '-11',
      });
      return {
        text: `目录已创建：${result.name}\tid=${result.folderId}\t父目录 ${result.parentId}`,
        structured: result,
      };
    },
  },
  {
    name: 'cloud189_delete',
    description:
      '删除云端文件或目录（默认移入回收站，可用 cloud189_recycle_restore 恢复）。fileType 默认 0（文件），目录传 1。支持单条 fileId 或批量 fileIds 数组。',
    inputSchema: {
      type: 'object',
      properties: {
        fileId: { type: 'string', description: '要删除的文件/目录 id（从 cloud189_list / cloud189_search 获取；与 fileIds 二选一）' },
        fileIds: {
          type: 'array',
          description: '批量删除的 id 列表（与 fileId 二选一；逐项执行，单个失败不影响其余）',
          items: { type: 'string' },
        },
        fileType: { type: 'string', enum: ['0', '1'], description: '0=文件（默认），1=目录' },
      },
      required: [],
      additionalProperties: false,
    },
    async handler(client, args) {
      const ids = (Array.isArray(args.fileIds) ? args.fileIds : [])
        .concat(args.fileId != null && String(args.fileId).trim() ? [args.fileId] : [])
        .map((id) => String(id).trim())
        .filter(Boolean);
      if (!ids.length) {
        throw new ApiError('fileId 或 fileIds 不能为空', { code: 'InvalidArgument' });
      }
      const fileType = args.fileType || '0';
      const results = [];
      for (const id of ids) {
        try {
          results.push(await client.deleteEntry(id, { fileType }));
        } catch (error) {
          results.push({ fileId: id, error: String(error.code || error.message || error) });
        }
      }
      const ok = results.filter((r) => !r.error);
      const failed = results.filter((r) => r.error);
      const lines = ok.map((r) => `已移入回收站：fileId=${r.fileId}（fileType=${r.fileType}）\n${r.message}\n${r.note}`);
      if (failed.length) {
        lines.push(`失败 ${failed.length}/${results.length} 个：\n${failed.map((r) => `- fileId=${r.fileId}：${r.error}`).join('\n')}`);
      }
      return { text: lines.join('\n'), structured: { results } };
    },
  },
  {
    name: 'cloud189_recycle_list',
    description: '列出回收站里的文件与目录（分页），用于确认删除结果或找回。',
    inputSchema: {
      type: 'object',
      properties: {
        pageNum: { type: 'integer', minimum: 1, default: 1 },
        pageSize: { type: 'integer', minimum: 1, maximum: 200, default: 60 },
      },
      additionalProperties: false,
    },
    async handler(client, args) {
      const r = await client.listRecycleBin(args);
      const lines = [
        `回收站第 ${r.pageNum} 页（共 ${r.total} 项）：${r.folders.length} 个目录、${r.files.length} 个文件`,
        ...r.folders.map((f) => `[目录] ${f.name}\tid=${f.id}\t${f.deletedAt || ''}`),
        ...r.files.map((f) => `[文件] ${f.name}\tid=${f.id}\t${f.size} B\t${f.deletedAt || ''}`),
      ];
      return { text: lines.join('\n'), structured: r };
    },
  },
  {
    name: 'cloud189_recycle_restore',
    description: '从回收站恢复指定的文件/目录（需要回收站里的 fileId）。',
    inputSchema: {
      type: 'object',
      properties: { fileId: { type: 'string', description: '回收站条目的 id' } },
      required: ['fileId'],
      additionalProperties: false,
    },
    async handler(client, args) {
      if (!args.fileId || !String(args.fileId).trim()) {
        throw new ApiError('fileId 不能为空', { code: 'InvalidArgument' });
      }
      const r = await client.restoreFromRecycleBin(args.fileId);
      return { text: `已恢复 fileId=${r.fileId}：${r.message}`, structured: r };
    },
  },
  {
    name: 'cloud189_recycle_empty',
    description:
      '清空回收站（不可恢复）。必须显式传 confirm="EMPTY_RECYCLE_BIN"，否则拒绝执行。',
    inputSchema: {
      type: 'object',
      properties: {
        confirm: {
          type: 'string',
          enum: ['EMPTY_RECYCLE_BIN'],
          description: '安全闸门：必须为 EMPTY_RECYCLE_BIN 才真正清空',
        },
      },
      required: ['confirm'],
      additionalProperties: false,
    },
    async handler(client, args) {
      // 安全闸门放在工具层：不依赖底层客户端，任何调用方都要过这道卡。
      if (args.confirm !== 'EMPTY_RECYCLE_BIN') {
        throw new ApiError('清空回收站不可恢复，必须传 confirm="EMPTY_RECYCLE_BIN"', {
          code: 'ConfirmationRequired',
        });
      }
      const r = await client.emptyRecycleBin({ confirm: args.confirm });
      return { text: `回收站已清空：${r.message}`, structured: r };
    },
  },
  {
    name: 'cloud189_status',
    description:
      '一次报两个通道的健康状态（排障入口，替代"分别调 quota/list 试错"）：PC 签名通道用配额接口实测（自带失效自动免密重签一次）；网页 cookie 通道用免密重签实测（副作用=顺带刷新 PC 密钥，与 c189_keepalive 同逻辑，网页活着才做）。网页失效时明确告知哪些工具不可用（mkdir/恢复/清空回收站），PC 工具不受影响。传 checkWeb=false 可只探 PC 通道。',
    inputSchema: {
      type: 'object',
      properties: {
        checkWeb: { type: 'boolean', description: '是否实测网页通道（默认 true；false 只探 PC 通道）' },
      },
      additionalProperties: false,
    },
    async handler(client, args) {
      const lines = [];
      // PC 通道：quota 自带 withRemint，失效自动免密重签一次
      let pcOk = false;
      try {
        const q = await client.quota();
        pcOk = true;
        lines.push(`PC 签名通道：正常（总 ${q.capacityText}，已用 ${q.usedText}，剩余 ${q.availableText}）`);
      } catch (error) {
        lines.push(`PC 签名通道：异常（${String(error.code || error.message || error).slice(0, 120)}）`);
      }
      // 网页通道：remint 成功即网页 SSO 活着
      let webOk = null;
      let webError = null;
      if (args.checkWeb !== false) {
        try {
          const cache = client.load();
          await remintPcSession(cache);
          client.persist();
          webOk = true;
          lines.push('网页 cookie 通道：正常（已顺带刷新 PC 密钥）');
        } catch (error) {
          webOk = false;
          webError = String(error.message || error).slice(0, 160);
          lines.push(`网页 cookie 通道：失效（${webError}）`);
          lines.push('→ mkdir/恢复回收站/清空回收站不可用；PC 通道（列目录/搜索/直链/上传/删除/配额）不受影响，需扫码复活网页会话');
        }
      } else {
        lines.push('网页 cookie 通道：未探测（checkWeb=false）');
      }
      const savedAt = Number(client.cache && client.cache.savedAt);
      lines.push(savedAt ? `会话文件 savedAt：${new Date(savedAt * 1000).toLocaleString('zh-CN')}` : '会话文件 savedAt：未知');
      return {
        text: lines.join('\n'),
        structured: { pcOk, webOk, webError },
      };
    },
  },
  {
    name: 'cloud189_quota',
    description: '查询云盘容量与已用空间（走 PC 签名通道，不依赖网页会话）。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async handler(client) {
      const q = await client.quota();
      return {
        text: `总容量 ${q.capacityText}，已用 ${q.usedText}，剩余 ${q.availableText}`,
        structured: q,
      };
    },
  },
];

export function toolCatalog() {
  return tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));
}

export async function callTool(client, name, args) {
  const tool = tools.find((t) => t.name === name);
  if (!tool) {
    throw new ApiError(`未知工具：${name}`, { code: 'UnknownTool' });
  }
  return tool.handler(client, args || {});
}
