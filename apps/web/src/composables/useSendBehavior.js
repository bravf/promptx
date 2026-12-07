import { ref } from 'vue'

const STORAGE_KEY = 'promptx:active-turn-send-behavior'
const options = [
  { value: 'steer', label: '发送并继续', description: '将新消息追加到当前正在运行的 Turn。' },
  { value: 'queue', label: '当前轮后发送', description: '等当前 Turn 结束后，再开始发送这条消息。' },
  { value: 'interrupt', label: '打断后重开', description: '停止当前 Turn，并立即用新消息开始下一轮。' },
]

function readSavedBehavior() {
  try {
    const saved = localStorage.getItem(STORAGE_KEY)
    return options.some(option => option.value === saved) ? saved : 'steer'
  } catch {
    return 'steer'
  }
}

const sendBehavior = ref(readSavedBehavior())

export function useSendBehavior() {
  function setSendBehavior(value) {
    if (!options.some(option => option.value === value)) return
    sendBehavior.value = value
    try { localStorage.setItem(STORAGE_KEY, value) } catch {}
  }

  return { sendBehavior, setSendBehavior, sendBehaviorOptions: options }
}
