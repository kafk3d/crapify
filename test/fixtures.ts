/** A shop whose tests check the discount well, run the coupon without checking it, and skip stock. */
export const shop = {
	'package.json': JSON.stringify({
		name: 'shop',
		type: 'module',
		scripts: { test: 'vitest run' },
		devDependencies: { vitest: '*' }
	}),
	'.gitignore': 'node_modules\n.env\n',
	'src/discount.ts': `export function discount(total: number): number {
	if (total >= 100) return 10;
	return 0;
}
`,
	'src/coupon.ts': `export function coupon(code: string): string {
	return code.trim();
}
`,
	'src/stock.ts': `export function inStock(count: number): boolean {
	return count > 0;
}
`,
	'test/shop.test.ts': `import { expect, it } from 'vitest';
import { discount } from '../src/discount.ts';
import { coupon } from '../src/coupon.ts';

it('discounts from 100', () => {
	expect(discount(100)).toBe(10);
	expect(discount(99)).toBe(0);
});
it('reads a coupon', () => {
	expect(coupon('A')).toBe('A');
});
`
};

export const bank = {
	'pyproject.toml': '[project]\nname = "bank"\nversion = "1"\n',
	'src/bank/__init__.py': '',
	'src/bank/limits.py': `def allowed_amount(amount, limit):
    return amount <= limit


def label(name):
    return name.strip()
`,
	'tests/__init__.py': '',
	'tests/test_limits.py': `import unittest
from bank.limits import allowed_amount, label


class Limits(unittest.TestCase):
    def test_limit(self):
        self.assertTrue(allowed_amount(5, 5))

    def test_label(self):
        self.assertEqual(label("a"), "a")
`
};
