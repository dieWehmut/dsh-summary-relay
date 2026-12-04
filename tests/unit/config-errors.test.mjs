import assert from 'node:assert/strict';
import test from 'node:test';
import { ConfigError, ConfigValidationError, ConflictError, DiscoveryError, MemoryPathError, MetadataError, SharedMemoryError, SyncError, normalizeError, serializeError } from '../../lib/errors.mjs';

test('error taxonomy retains stable codes, details and causes', () => {
  const error = new SharedMemoryError('ERR_TEST', 'failure', { details: { path: 'x' }, cause: new Error('root') });
  assert.equal(error.toJSON().code, 'ERR_TEST');
  assert.equal(error.details.path, 'x');
  assert.equal(error.cause.message, 'root');
  assert.equal(new ConfigError('bad').code, 'ERR_CONFIG');
  assert.equal(new ConfigValidationError('bad', 'field').code, 'ERR_CONFIG_VALIDATION');
  assert.equal(new MemoryPathError('bad', '../').code, 'ERR_MEMORY_PATH');
  assert.equal(new MetadataError('bad').code, 'ERR_METADATA');
  assert.equal(new DiscoveryError('bad').code, 'ERR_DISCOVERY');
  assert.equal(new SyncError('bad').code, 'ERR_SYNC');
  assert.equal(new ConflictError('choose', ['a']).conflict[0], 'a');
  assert.equal(new ConfigValidationError('bad', 'field').toJSON().context.field, 'field');
  assert.equal(new SharedMemoryError('legacy', 'bad', { cause: error }).cause, error);
  assert.equal(new SharedMemoryError('ERR_TEST', 'bad', null).toJSON().details.constructor, Object);
  assert.equal(normalizeError(error), error);
  assert.equal(normalizeError(new Error('other'), SyncError).code, 'ERR_SYNC');
  assert.equal(normalizeError('text').message, 'text');
  assert.equal(serializeError(error).code, 'ERR_TEST');
  const system = new Error('permission'); system.code = 'EACCES';
  assert.equal(serializeError(system).details.systemCode, 'EACCES');
  assert.deepEqual(serializeError(new Error('ordinary')).details, {});
  assert.equal(serializeError('plain').message, 'plain');
});
