// What the mesh workers run: one independent unit of a stage per job.
import { encodePng, type Picture } from "../capture/image";
import type { Camera } from "./camera";
import { findBackdrop, findOutline } from "./outlines";
import { readView, type View } from "./read";
import { share, sharePicture } from "./share";
import { type Guess, scoreShadow, type ShadowTarget, type Vote, voteView } from "./shell";
import { triangulate } from "./surface";
import { writeMask } from "./write";

export interface JobPayloads {
  read: { captures: string; name: string };
  triangulate: { cells: Float64Array[]; cameras: Camera[]; first: number; end: number };
  backdrop: { views: View[] };
  outline: { view: View; backdrop: Picture };
  vote: {
    voxels: Float64Array;
    view: View;
    outline: Uint8Array;
    camera: Camera;
    points: Float64Array;
    faces: Int32Array;
  };
  shadow: { voxels: Float64Array; targets: ShadowTarget[]; guesses: Guess[] };
  writeMask: { path: string; image: Uint8Array; width: number; height: number };
  writePicture: { path: string; picture: Picture };
}

export type JobKind = keyof JobPayloads;

export type Job = { [K in JobKind]: { kind: K } & JobPayloads[K] }[JobKind];

export interface JobResults {
  read: View;
  triangulate: Float64Array;
  backdrop: Picture;
  outline: Uint8Array;
  vote: Vote;
  shadow: number[];
  writeMask: null;
  writePicture: null;
}

export type ResultOf<J extends Job> = JobResults[J["kind"]];

export interface Outcome {
  value: unknown;
  /** Buffers moved to the main thread instead of copied. */
  transfer?: Transferable[];
}

export async function runJob(job: Job): Promise<Outcome> {
  switch (job.kind) {
    case "read": {
      const view = await readView(job.captures, job.name);
      return {
        value: {
          ...view,
          painted: share(view.painted),
          cells: share(view.cells),
          black: sharePicture(view.black),
        } satisfies View,
      };
    }
    case "triangulate": {
      const points = triangulate(job.cells, job.cameras, job.first, job.end);
      return { value: points, transfer: [points.buffer] };
    }
    case "backdrop":
      return { value: sharePicture(findBackdrop(job.views)) };
    case "outline":
      return { value: share(findOutline(job.view, job.backdrop)) };
    case "vote": {
      const vote = voteView(job.voxels, job.view, job.outline, job.camera, job.points, job.faces);
      return { value: vote, transfer: [vote.outside.buffer, vote.inFront.buffer] };
    }
    case "shadow":
      return { value: job.guesses.map((guess) => scoreShadow(job.voxels, job.targets, guess)) };
    case "writeMask":
      await writeMask(job.path, job.image, { width: job.width, height: job.height });
      return { value: null };
    case "writePicture":
      await Bun.write(job.path, encodePng(job.picture));
      return { value: null };
  }
}
