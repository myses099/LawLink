const pairButton = document.querySelector("#pair-button");
const pairInput = document.querySelector("#pairing-code");
const pairMessage = document.querySelector("#pair-message");

function normalizeCode(value) {
  return value.trim().toUpperCase().replace(/\s+/g, "");
}

pairInput?.addEventListener("input", () => {
  pairInput.value = normalizeCode(pairInput.value);
});

pairButton?.addEventListener("click", () => {
  const code = normalizeCode(pairInput?.value ?? "");
  if (!/^[A-Z0-9]{12}$/.test(code)) {
    if (pairMessage) {
      pairMessage.textContent = "请输入电脑端生成的 12 位配对码。";
    }
    pairInput?.focus();
    return;
  }
  if (pairMessage) {
    pairMessage.textContent =
      "配对界面已就绪，设备连接将在下一阶段接入。";
  }
});
