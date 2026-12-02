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
 */
export const writeJSON = async (filePath: string, content: any) => {
  const data = jsonEncode(content) ?? '';
  const tmpFile = `${filePath}.${process.pid}.tmp`;
  const written = await writeFile(tmpFile, data, 'utf8');
  if (!written) {
    return false;
  }
  try {
    fs.renameSync(tmpFile, filePath);
    return true;
  } catch {
    deleteFile(tmpFile);
    return false;
  }
};

export const getFiles = (dir: string) => {
  return new Promise<string[]>((resolve) => {
    fs.readdir(dir, (err, files) => {
      resolve(err ? [] : files);
    });
  });
};
