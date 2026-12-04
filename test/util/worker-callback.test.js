import QUnit from 'qunit';
import { workerCallback } from '../../src/util/worker-callback';

// A minimal stand-in for the transmuxer worker. Like a native EventTarget, a listener
// removed during a dispatch is not called afterwards in that dispatch.
const createFakeWorker = () => {
  const listeners = [];
  const posted = [];

  return {
    posted,
    addEventListener(type, listener) {
      listeners.push(listener);
    },
    removeEventListener(type, listener) {
      const index = listeners.indexOf(listener);

      if (index !== -1) {
        listeners.splice(index, 1);
      }
    },
    postMessage(message) {
      posted.push(message);
    },
    reply(data) {
      const event = { data };

      listeners.slice().forEach((listener) => {
        if (listeners.indexOf(listener) !== -1) {
          listener(event);
        }
      });
    },
    listenerCount() {
      return listeners.length;
    }
  };
};

// Detaches an ArrayBuffer, as sending it to the worker with postMessage does.
const detach = (buffer) => {
  const channel = new MessageChannel();

  channel.port1.postMessage(buffer, [buffer]);
  channel.port1.close();
  channel.port2.close();
};

QUnit.module('workerCallback');

QUnit.test('sends a different requestId with each request', function(assert) {
  const worker = createFakeWorker();

  workerCallback({ action: 'probeTs', transmuxer: worker, callback() {} });
  workerCallback({ action: 'probeTs', transmuxer: worker, callback() {} });

  assert.equal(typeof worker.posted[0].requestId, 'number', 'the request has an id');
  assert.notEqual(worker.posted[0].requestId, worker.posted[1].requestId, 'the ids are different');
});

QUnit.test('a reply is handled only by the request that sent it', function(assert) {
  const worker = createFakeWorker();
  const calls = [];

  // The first request stands for one whose segment request was aborted: its listener
  // is still registered when the second request for the same action is sent.
  workerCallback({
    action: 'probeTs',
    transmuxer: worker,
    callback: (data) => calls.push(['first', data.result])
  });
  workerCallback({
    action: 'probeTs',
    transmuxer: worker,
    callback: (data) => calls.push(['second', data.result])
  });

  const [first, second] = worker.posted;

  worker.reply({ action: 'probeTs', requestId: first.requestId, result: 'a' });
  assert.deepEqual(calls, [['first', 'a']], 'only the first callback was called');
  assert.equal(worker.listenerCount(), 1, 'the second request still waits for its reply');

  worker.reply({ action: 'probeTs', requestId: second.requestId, result: 'b' });
  assert.deepEqual(
    calls,
    [['first', 'a'], ['second', 'b']],
    'the second reply was handled by the second request'
  );
  assert.equal(worker.listenerCount(), 0, 'no listener is left');
});

QUnit.test('does not read bytes that another request already transferred', function(assert) {
  const worker = createFakeWorker();
  let firstBuffer;
  let secondData;

  workerCallback({
    action: 'probeTs',
    transmuxer: worker,
    data: new Uint8Array(4),
    // Like the real probeTs caller, the first callback sends the bytes on to the worker,
    // which detaches their buffer.
    callback: ({ data }) => {
      firstBuffer = data.buffer;
      detach(firstBuffer);
    }
  });
  workerCallback({
    action: 'probeTs',
    transmuxer: worker,
    data: new Uint8Array(4),
    callback: ({ data }) => {
      secondData = data;
    }
  });

  // The worker replies to probeTs with the segment bytes as a Uint8Array.
  // Before the fix, the second listener also took this reply and threw
  // "Cannot perform Construct on a detached ArrayBuffer".
  worker.reply({
    action: 'probeTs',
    requestId: worker.posted[0].requestId,
    data: new Uint8Array([1, 2, 3, 4])
  });
  assert.equal(firstBuffer.byteLength, 0, 'the first callback detached its buffer');
  assert.notOk(secondData, 'the second request did not handle the first reply');
  assert.equal(worker.listenerCount(), 1, 'the second request still waits for its reply');

  worker.reply({
    action: 'probeTs',
    requestId: worker.posted[1].requestId,
    data: new Uint8Array([5, 6, 7, 8])
  });
  assert.deepEqual(
    Array.from(secondData),
    [5, 6, 7, 8],
    'the second request read the bytes of its own reply'
  );
  assert.equal(worker.listenerCount(), 0, 'no listener is left');
});

QUnit.test('ignores a reply without a requestId', function(assert) {
  const worker = createFakeWorker();
  const done = [];

  workerCallback({
    action: 'pushMp4Captions',
    endAction: 'mp4Captions',
    transmuxer: worker,
    callback: (data) => done.push(data.captions)
  });

  worker.reply({ action: 'mp4Captions', captions: ['other'] });
  assert.deepEqual(done, [], 'the callback was not called');
  assert.equal(worker.listenerCount(), 1, 'the request still waits for its reply');

  worker.reply({ action: 'mp4Captions', requestId: worker.posted[0].requestId, captions: ['own'] });
  assert.deepEqual(done, [['own']], 'the request handled its own reply');
  assert.equal(worker.listenerCount(), 0, 'no listener is left');
});

QUnit.test('ignores a reply to another request or action', function(assert) {
  const worker = createFakeWorker();
  const done = [];

  workerCallback({
    action: 'pushMp4Captions',
    endAction: 'mp4Captions',
    transmuxer: worker,
    callback: (data) => done.push(data.captions)
  });

  const { requestId } = worker.posted[0];

  worker.reply({ action: 'mp4Captions', requestId: requestId + 1, captions: ['other'] });
  worker.reply({ action: 'probeTs', requestId });
  assert.deepEqual(done, [], 'the callback was not called');
  assert.equal(worker.listenerCount(), 1, 'the request still waits for its reply');

  worker.reply({ action: 'mp4Captions', requestId, captions: ['own'] });
  assert.deepEqual(done, [['own']], 'the request handled its own reply');
  assert.equal(worker.listenerCount(), 0, 'no listener is left');
});
