// Default wording. {{name}} style placeholders are filled from the job; blank lines separate paragraphs.
// `locked` messages protect accounts, so they can be reworded but never switched off.
const order = (label, subject, heading, body) => ({ label, subject, heading, body, group: "Orders", block: "order", action: "View your order" });

export const TEMPLATES = {
  verify_email: { group: "Account", locked: true, label: "Email verification", subject: "Verify your CAMX.lk email", heading: "Confirm your email address", body: "Enter this code to confirm your email address. It works for {{minutes}} minutes.\n\nIf you did not ask for it, you can ignore this message.", block: "code" },
  already_registered: { group: "Account", locked: true, label: "Registration with an existing email", subject: "You already have a CAMX.lk account", heading: "You already have an account", body: "Someone tried to create a CAMX.lk account with this email address, but you already have one.\n\nIf it was you, sign in or reset your password. Otherwise no action is needed.", action: "Sign in" },
  welcome: { group: "Account", label: "Welcome", subject: "Welcome to CAMX.lk", heading: "Welcome, {{name}}", body: "Your account is ready. You can now track orders, save addresses and check out faster.", action: "Go to your account" },
  password_reset: { group: "Account", locked: true, label: "Password reset", subject: "Your CAMX.lk password reset code", heading: "Reset your password", body: "Enter this code to choose a new password. It works for {{minutes}} minutes.\n\nIf you did not ask for it, your password has not changed.", block: "code" },
  password_changed: { group: "Account", locked: true, label: "Password changed", subject: "Your CAMX.lk password was changed", heading: "Your password was changed", body: "The password of your account was changed on {{time}}. Every other device was signed out.\n\nIf this was not you, reset your password now and contact us.", action: "Reset your password" },
  new_sign_in: { group: "Account", locked: true, label: "Sign-in from a new device", subject: "New sign-in to your CAMX.lk account", heading: "New sign-in", body: "Your account was used to sign in on {{time}} from {{device}}.\n\nIf this was not you, change your password and sign out the other devices from your account page.", action: "Review your devices" },
  security_change: { group: "Account", locked: true, label: "Security setting changed", subject: "A security setting of your CAMX.lk account changed", heading: "Security setting changed", body: "{{change}} on {{time}}.\n\nIf this was not you, change your password and contact us.", action: "Review your account" },
  order_pending: order("Order received", "We received your order {{orderId}}", "Thank you, {{name}}", "We have received your order and will email you as it moves along."),
  order_paid: order("Payment confirmed", "Payment confirmed for {{orderId}}", "Payment confirmed", "We have received your payment. We will now prepare your order."),
  order_bank_rejected: order("Bank transfer not matched", "We could not match your transfer for {{orderId}}", "We could not confirm your transfer", "We could not match the bank transfer details you gave us with a payment.\n\nPlease check the reference and amount, then reply to this email or contact us with your receipt."),
  order_confirmed: order("Order confirmed", "Your order {{orderId}} is confirmed", "Your order is confirmed", "We have confirmed your order and will start preparing it."),
  order_processing: order("Order being prepared", "We are preparing your order {{orderId}}", "We are preparing your order", "Your items are being prepared for delivery."),
  order_packed: order("Order packed", "Your order {{orderId}} is packed", "Your order is packed", "Your order is packed and waiting for the courier."),
  order_shipped: order("Order shipped", "Your order {{orderId}} is on its way", "Your order is on its way", "Your order has been handed to the courier."),
  order_delivered: order("Order delivered", "Your order {{orderId}} was delivered", "Your order was delivered", "Your order has been delivered. We hope you like it.\n\nIf something is not right, tell us from the order page."),
  order_cancelled: order("Order cancelled", "Your order {{orderId}} was cancelled", "Your order was cancelled", "Your order has been cancelled. If you have already paid, we will contact you about your refund."),
  order_returned: order("Return received", "We received your return for {{orderId}}", "We received your return", "We have received the items you sent back."),
  return_requested: order("Return requested", "Return request for {{orderId}}", "We received your return request", "We will check your request and reply soon. Please keep the items and packaging until then."),
  return_rejected: order("Return not accepted", "Your return request for {{orderId}}", "We could not accept this return", "We looked at your return request and could not accept it. Reply to this email if you have questions."),
  order_refunded: order("Refund completed", "Refund for order {{orderId}}", "Your refund was made", "We refunded LKR {{refundAmount}}. Depending on your bank it can take several days to appear."),
  low_stock: { group: "Staff", label: "Low stock alert", subject: "Low stock on CAMX.lk", heading: "Low stock", body: "These products are running out:\n\n{{list}}" },
  email_test: { group: "Staff", label: "Test message", subject: "CAMX.lk test email", heading: "Email works", body: "This is a test message sent from the CAMX.lk admin on {{time}}." },
};
