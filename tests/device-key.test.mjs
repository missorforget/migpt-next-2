import assert from 'node:assert/strict';
import test from 'node:test';

import { findMiDevice, normalizeMiDeviceKey } from '../packages/miot/dist/index.js';

const minaDevices = [
  {
    deviceID: '150xxxx91',
    miotDID: '426xxxx21',
    name: '客厅音箱',
    alias: '小爱音箱Pro',
    mac: 'AA:BB:CC:DD:EE:FF',
    hardware: 'LX06',
  },
  {
    deviceID: '268xxxx23',
    miotDID: '268xxxx24',
    name: '卧室音箱',
    mac: '11-22-33-44-55-66',
    hardware: 'S12A',
  },
];

const kMinaFields = ['deviceID', 'miotDID', 'name', 'alias', 'mac'];

test('normalizes case, spaces and mac separators', () => {
  assert.equal(normalizeMiDeviceKey(' AA:BB:CC:DD:EE:FF '), 'aabbccddeeff');
  assert.equal(normalizeMiDeviceKey('aa-bb-cc-dd-ee-ff'), 'aabbccddeeff');
  assert.equal(normalizeMiDeviceKey(' A1B2C3D4 '), 'a1b2c3d4');
  assert.equal(normalizeMiDeviceKey(undefined), '');
});

test('matches device by name / alias / deviceID / miotDID', () => {
  assert.equal(findMiDevice(minaDevices, '客厅音箱', kMinaFields)?.deviceID, '150xxxx91');
  assert.equal(findMiDevice(minaDevices, '小爱音箱Pro', kMinaFields)?.deviceID, '150xxxx91');
  assert.equal(findMiDevice(minaDevices, '268xxxx23', kMinaFields)?.name, '卧室音箱');
  assert.equal(findMiDevice(minaDevices, '426xxxx21', kMinaFields)?.name, '客厅音箱');
});

test('matches mac regardless of case and separators (documented behavior)', () => {
  // 配置里写成小写 + 短横线，小米返回大写 + 冒号
  assert.equal(
    findMiDevice(minaDevices, 'aa-bb-cc-dd-ee-ff', kMinaFields)?.deviceID,
    '150xxxx91',
  );
  assert.equal(
    findMiDevice(minaDevices, '112233445566', kMinaFields)?.deviceID,
    '268xxxx23',
  );
});

test('matches name case-insensitively but still prefers exact match', () => {
  const devices = [
    { name: 'Speaker', did: '1' },
    { name: 'speaker', did: '2' },
  ];
  // 精确匹配优先，不会被归一化后的同名项抢走
  assert.equal(findMiDevice(devices, 'speaker', ['name', 'did'])?.did, '2');
  assert.equal(findMiDevice(devices, 'SPEAKER', ['name', 'did'])?.did, '1');
});

test('returns undefined for unknown or empty key (no wrong device)', () => {
  assert.equal(findMiDevice(minaDevices, '不存在的音箱', kMinaFields), undefined);
  assert.equal(findMiDevice(minaDevices, '', kMinaFields), undefined);
  assert.equal(findMiDevice(minaDevices, undefined, kMinaFields), undefined);
  assert.equal(findMiDevice(undefined, '客厅音箱', kMinaFields), undefined);
});
