// Capturing a queue of cars unattended.
import type { Car } from "./cars";
import { Interrupted, stopRaised } from "./interrupt";

/** Capture each car in turn. A car that fails is reported and left behind; stopping ends the queue. */
export async function captureBatch<T>(
  cars: Car[],
  capture: (car: Car) => Promise<T>,
): Promise<{ done: [Car, T][]; failed: [Car, Error][] }> {
  const done: [Car, T][] = [];
  const failed: [Car, Error][] = [];
  for (const car of cars) {
    try {
      done.push([car, await capture(car)]);
    } catch (error) {
      if (error instanceof Interrupted) throw error;
      console.log(`\nCapturing the ${car.name} failed: ${(error as Error).message}\n`);
      failed.push([car, error as Error]);
    }
    // Closing Paint Shop swallows errors, which may include the one that stops the program.
    if (stopRaised()) throw new Interrupted();
  }
  return { done, failed };
}
