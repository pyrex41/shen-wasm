import primeShen from '../../vendor/shen-43.7/tests/prime.shen?raw';
import nQueensShen from '../../vendor/shen-43.7/tests/n queens.shen?raw';
import bubbleV2Shen from '../../vendor/shen-43.7/tests/bubble version 2.shen?raw';
import einsteinsRiddleShen from '../../vendor/shen-43.7/tests/einsteins-riddle.shen?raw';
import powersetShen from '../../vendor/shen-43.7/tests/powerset.shen?raw';
import cartprodShen from '../../vendor/shen-43.7/tests/cartprod.shen?raw';
import changeShen from '../../vendor/shen-43.7/tests/change.shen?raw';
import unificationShen from '../../vendor/shen-43.7/tests/unification.shen?raw';
import calculatorShen from '../../vendor/shen-43.7/tests/calculator.shen?raw';

export interface ShenSuiteBenchmarkSpec {
  id: string;
  name: string;
  expr: string;
  expected: string;
  source: string;
}

export const SHEN_SUITE_BENCHMARKS: ShenSuiteBenchmarkSpec[] = [
  {
    id: 'prime',
    name: 'prime.shen',
    expr: '(prime*? 97)',
    expected: 'true',
    source: primeShen,
  },
  {
    id: 'n-queens',
    name: 'n queens.shen',
    expr: '(length (n-queens 5))',
    expected: '10',
    source: nQueensShen,
  },
  {
    id: 'bubble-v2',
    name: 'bubble version 2.shen',
    expr: '(bubble-sort [3 1 4 1 5 9 2 6])',
    expected: '[9 6 5 4 3 2 1 1]',
    source: bubbleV2Shen,
  },
  {
    id: 'einsteins-riddle',
    name: 'einsteins-riddle.shen',
    expr: '(prolog? (riddle))',
    expected: 'german',
    source: einsteinsRiddleShen,
  },
  {
    id: 'powerset',
    name: 'powerset.shen',
    expr: '(length (powerset* [1 2 3 4]))',
    expected: '16',
    source: powersetShen,
  },
  {
    id: 'cartprod',
    name: 'cartprod.shen',
    expr: '(cartesian-product [1 2] [a b])',
    expected: '[[1 a] [1 b] [2 a] [2 b]]',
    source: cartprodShen,
  },
  {
    id: 'change',
    name: 'change.shen',
    expr: '(count-change 10)',
    expected: '11',
    source: changeShen,
  },
  {
    id: 'unification',
    name: 'unification.shen',
    expr: '(unify [f (intern "X") a] [f b (intern "Y")])',
    expected: '[[Y | a] [X | b]]',
    source: unificationShen,
  },
  {
    id: 'calculator',
    name: 'calculator.shen',
    expr: '(do-calculation [[num 3] + [[num 4] * [num 5]]])',
    expected: '23',
    source: calculatorShen,
  },
];
