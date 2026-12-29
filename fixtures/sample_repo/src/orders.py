from src.cart import Cart
from src.pricing import calculate_tax

def checkout(cart, payment_gateway):
    amount = cart.total()
    receipt = payment_gateway.charge(amount)
    return {"amount": amount, "receipt": receipt, "tax": calculate_tax(amount)}
