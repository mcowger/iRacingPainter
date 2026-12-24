// The network's shape and the layout of its flattened parameters.
export const HIDDEN = 32;
export const BATCH = 2048;
export const STEPS = 40000;
export const INPUTS = 18;
export const OUTPUTS = 6;

export interface MatrixLayout {
  offset: number;
  rows: number;
  columns: number;
}

export interface VectorLayout {
  offset: number;
  length: number;
}

function layer(offset: number, rows: number, columns: number) {
  return {
    weight: { offset, rows, columns } satisfies MatrixLayout,
    bias: { offset: offset + rows * columns, length: columns } satisfies VectorLayout,
    end: offset + rows * columns + columns,
  };
}

const first = layer(0, INPUTS, HIDDEN);
const second = layer(first.end, HIDDEN, HIDDEN);
const third = layer(second.end, HIDDEN, OUTPUTS);

export const LAYERS = [first, second, third] as const;
export const PARAMETERS = third.end;
