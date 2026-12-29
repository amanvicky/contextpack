TAX_RATE = 0.18
DISCOUNTS = {"SAVE10": 0.10, "SAVE20": 0.20}

def apply_discount(subtotal, discount_code):
    rate = DISCOUNTS.get(discount_code, 0)
    return subtotal * (1 - rate)

def calculate_tax(amount):
    return amount * TAX_RATE
