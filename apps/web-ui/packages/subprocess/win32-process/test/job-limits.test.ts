import assert from "node:assert/strict";
import { it } from "node:test";
import {
  JOBOBJECT_EXTENDED_LIMIT_FLAGS_OFFSET,
  JOBOBJECT_EXTENDED_LIMIT_SIZE,
  JOB_OBJECT_LIMIT_BREAKAWAY_OK,
  JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
  JobObjectExtendedLimitInformation,
} from "../src/abi.ts";
import type { Win32ProcessBindings } from "../src/ffi.ts";
import { createKillOnCloseJob } from "../src/process.ts";

it("sets both KILL_ON_JOB_CLOSE and BREAKAWAY_OK on managed Windows Job Objects", () => {
  const fakeJob = 0x1234n;
  let capturedClass = -1;
  let capturedFlags = 0;
  let capturedLength = 0;

  const api = {
    createJobObjectW: () => fakeJob,
    setInformationJobObject: (
      job: bigint,
      infoClass: number,
      information: Buffer,
      length: number,
    ) => {
      assert.equal(job, fakeJob);
      capturedClass = infoClass;
      capturedFlags = information.readUInt32LE(JOBOBJECT_EXTENDED_LIMIT_FLAGS_OFFSET);
      capturedLength = length;
      return 1;
    },
    closeHandle: () => 1,
    getLastError: () => 0,
  } as unknown as Win32ProcessBindings;

  const result = createKillOnCloseJob(api);
  assert.equal(result, fakeJob);
  assert.equal(capturedClass, JobObjectExtendedLimitInformation);
  assert.equal(capturedLength, JOBOBJECT_EXTENDED_LIMIT_SIZE);
  assert.equal(capturedFlags, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK);
});

it("closes the Job handle and throws when SetInformationJobObject fails", () => {
  const fakeJob = 0x5678n;
  const closed: bigint[] = [];

  const api = {
    createJobObjectW: () => fakeJob,
    setInformationJobObject: () => 0,
    closeHandle: (handle: bigint) => {
      closed.push(handle);
      return 1;
    },
    getLastError: () => 5,
    formatMessageW: () => 0,
  } as unknown as Win32ProcessBindings;

  assert.throws(() => createKillOnCloseJob(api), /SetInformationJobObject/);
  assert.deepEqual(closed, [fakeJob]);
});
