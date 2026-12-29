from src.pricing import apply_discount, calculate_tax

class Cart:
    def __init__(self):
        self.items = []

    def add_item(self, product, quantity):
        self.items.append((product, quantity))

    def total(self, discount_code=None):
        subtotal = sum(p.price * q for p, q in self.items)
        subtotal = apply_discount(subtotal, discount_code)
        return subtotal + calculate_tax(subtotal)
