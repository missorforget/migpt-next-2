import * as fs from 'node:fs';
import * as path from 'node:path';

import { jsonDecode, jsonEncode } from '@mi-gpt/utils/parse';

export const kRoot = process.cwd();

export const kEnvs = process.env as any;

export const exists = (filePath: string) => fs.existsSync(filePath);

export const getFullPath = (filePath: string) => path.resolve(filePath);

export const getExtname = (filePath: string) => path.extname(filePath).slice(1);

export const deleteFile = (filePath: string) => {
  try {
    fs.rmSync(filePath);
    return true;
  } catch {
    return false;
  }
};

export const readFile = <T = any>(filePath: string, options?: fs.WriteFileOptions) => {
  const dirname = path.dirname(filePath);
  if (!fs.existsSync(dirname)) {
    return undefined;
  }
  return new Promise<T | undefined>((resolve) => {
    fs.readFile(filePath, options, (err, data) => {
      resolve(err ? undefined : (data as any));
    });
  });
};

export const writeFile = (
  filePath: string,
  data: string | NodeJS.ArrayBufferView,
  options?: fs.WriteFileOptions,
) => {
  const dirname = path.dirname(filePath);
  if (!fs.existsSync(dirname)) {
    fs.mkdirSync(dirname, { recursive: true });
  }
  return new Promise<boolean>((resolve) => {
    if (options) {
      fs.writeFile(filePath, data, options, (err) => {
        resolve(!err);
      });
    } else {
      fs.writeFile(filePath, data, (err) => {
        resolve(!err);
      });
    }
  });
};

export const readString = (filePath: string) => readFile<string>(filePath, 'utf8');

export const writeString = (filePath: string, content: string) =>
  writeFile(filePath, content, 'utf8');

export const readJSON = async (filePath: string) =>
  jsonDecode(await readFile<string>(filePath, 'utf8'));

/**
 * 原子写入 JSON
 *
 * `.mi.json` 里存着登录凭证，长期运行时会频繁（重）写。直接覆盖写入一旦
 * 被打断（进程被杀、磁盘满、多音箱并发写）就会留下半截文件，下次启动
 * 直接读不出账号。这里先写临时文件再 rename，保证要么旧内容要么新内容。
 *
 * 12-03 补：同一进程里多台音箱会并发写同一个文件（限流状态、预算状态），
 * 而临时文件名原来只带 pid —— 同进程内两次写会撞同一个 tmp 文件，可能写进
 * 彼此的内容，rename 之后就是一份**语法合法但内容错乱**的 JSON。
 * 现在按路径排队串行写，tmp 名再加序号，彻底避开这个坑。
 */
const writeQueues = new Map<string, Promise<boolean>>();
let tmpSeq = 0;

async function doWriteJSON(filePath: string, content: any, mode?: number) {
  const data = jsonEncode(content) ?? '';
  tmpSeq += 1;
  const tmpFile = `${filePath}.${process.pid}.${tmpSeq}.tmp`;
  const written = await writeFile(tmpFile, data, 'utf8');
  if (!written) {
    deleteFile(tmpFile);
    return false;
  }
  try {
    fs.renameSync(tmpFile, filePath);
  } catch {
    deleteFile(tmpFile);
    return false;
  }
  if (mode !== undefined) {
    // 落盘权限（`.mi.json` 用 0600）：容器里常见多用户共用宿主机目录，
    // 默认 0644 会让同组/其他用户读到 serviceToken。Windows 上 chmod 只能
    // 改只读位，失败也不影响功能，所以静默忽略。
    try {
      fs.chmodSync(filePath, mode);
    } catch {
      // ignore
    }
  }
  return true;
}

export const writeJSON = (filePath: string, content: any, mode?: number): Promise<boolean> => {
  // 同一个文件的所有写入排成一队，后一次一定看到前一次的结果
  const prev = writeQueues.get(filePath) ?? Promise.resolve(true);
  const task = prev.then(() => doWriteJSON(filePath, content, mode));
  writeQueues.set(filePath, task);
  const cleanup = () => {
    if (writeQueues.get(filePath) === task) {
      writeQueues.delete(filePath);
    }
  };
  task.then(cleanup, cleanup);
  return task;
};

export const getFiles = (dir: string) => {
  return new Promise<string[]>((resolve) => {
    fs.readdir(dir, (err, files) => {
      resolve(err ? [] : files);
    });
  });
};
