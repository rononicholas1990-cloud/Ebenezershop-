const form = document.getElementById("payment-form");

const button = document.getElementById("pay-button");

const messageBox = document.getElementById("message");

function showMessage(text, type = "info") {

  messageBox.hidden = false;

  messageBox.className = `message ${type}`;

  messageBox.textContent = text;

}

const wait = ms =>
  new Promise(resolve => setTimeout(resolve, ms));


form.addEventListener("submit", async event => {

  event.preventDefault();

  const phone =
    document.getElementById("phone").value.trim();

  const amount =
    Number(document.getElementById("amount").value);

  if (
    !Number.isInteger(amount) ||
    amount < 1 ||
    amount > 250000
  ) {

    showMessage(
      "Enter a valid amount between KSh 1 and KSh 250,000.",
      "error"
    );

    return;

  }

  button.disabled = true;

  button.textContent = "Sending request...";

  showMessage(
    "Contacting payment provider. Please wait.",
    "info"
  );

  try {

    const response = await fetch(
      "/api/mpesa/stk-push",
      {
        method: "POST",

        headers: {
          "Content-Type": "application/json"
        },

        body: JSON.stringify({
          phone,
          amount
        })
      }
    );

    const result = await response.json();

    if (!response.ok || result.success !== true) {

      throw new Error(
        result.message || "Payment request rejected."
      );

    }

    showMessage(
      "STK request accepted. Check your phone and enter your M-Pesa PIN only if you initiated this payment.",
      "info"
    );

    // Check transaction status every five seconds.

    let finalStatus = result.status || "processing";

    for (let attempt = 0; attempt < 24; attempt++) {

      await wait(5000);

      const check = await fetch(
        `/api/mpesa/verify/${encodeURIComponent(result.paymentKey)}`
      );

      const statusData = await check.json();

      if (!check.ok || statusData.success !== true) {
        continue;
      }

      finalStatus = statusData.status;

      if (finalStatus === "success") {

        showMessage(
          `Payment confirmed. Amount: KSh ${statusData.amount}. Receipt: ${statusData.receiptNumber || "Not supplied"}. Reference: ${statusData.reference}.`,
          "success"
        );

        return;

      }

      if (
        ["failed", "cancelled", "expired"].includes(finalStatus)
      ) {

        showMessage(
          `Payment ${finalStatus}. ${statusData.resultDesc || ""}`,
          "error"
        );

        return;

      }

      showMessage(
        "Waiting for M-Pesa confirmation. Please check your phone.",
        "info"
      );

    }

    showMessage(
      `Payment is still ${finalStatus}. Do not submit another payment until you check the transaction.`,
      "info"
    );

  } catch (error) {

    showMessage(
      error.message || "Something went wrong.",
      "error"
    );

  } finally {

    button.disabled = false;

    button.textContent = "Prompt M-Pesa PIN";

  }

});
