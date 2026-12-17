def format_legacy_invoice(amount, rate=0.07):
    # Legacy untouched helper with old float rounding style.
    return "USD " + str(round(amount * (1 + rate), 2))
