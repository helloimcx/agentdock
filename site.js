const scenarios = [
  {
    request: document.querySelector('.request').textContent,
    jobs: Array.from(document.querySelectorAll('.job'), item => item.textContent),
    result: document.querySelector('.result').textContent
  },
  {
    request: '把这周的用户反馈跟现有问题对一下，先处理哪几个？',
    jobs: ['比对已知问题和修复记录', '按影响范围归类反馈', '整理复现步骤和优先级'],
    result: '建议先修复登录超时。12 条反馈指向同一个问题，其中 4 条提供了复现步骤。'
  },
  {
    request: '周会前帮我汇总各项目进展，标出需要我拍板的事。',
    jobs: ['梳理本周已合并的改动', '核对里程碑和延期风险', '汇总各项目的待决事项'],
    result: '桌面端已完成验收。移动端还差一轮真机测试，需要你确认是否顺延到周三发布。'
  }
];
const buttons = document.querySelectorAll('#demo .tabs button');
buttons.forEach((button, index) => {
  button.addEventListener('click', () => {
    const scenario = scenarios[index];
    buttons.forEach(item => item.setAttribute('aria-pressed', String(item === button)));
    document.querySelector('.request').textContent = scenario.request;
    document.querySelectorAll('.job').forEach((job, i) => job.textContent = scenario.jobs[i]);
    document.querySelector('.result').textContent = scenario.result;
  });
});

const deviceTasks = [
  {
    assignment: '设计组 · 核对发布所需的商店截图',
    access: '只读共享的截图目录，未开启命令执行',
    outcome: '已找到 5 张新版截图，还缺一张深色模式的首页截图。'
  },
  {
    assignment: document.querySelector('#assignment').textContent,
    access: document.querySelector('#access').textContent,
    outcome: document.querySelector('#outcome').textContent
  },
  {
    assignment: '移动端 · 在真机上检查登录页面',
    access: '已授权读取当前屏幕的界面元素',
    outcome: '真机已显示登录页，手机号输入框和验证码按钮均可见。'
  }
];
const devices = document.querySelectorAll('.nodes button');
const routes = document.querySelectorAll('.routes i');
devices.forEach((device, index) => {
  device.addEventListener('click', () => {
    devices.forEach((item, i) => {
      item.setAttribute('aria-pressed', String(i === index));
      routes[i].classList.toggle('selected', i === index);
    });
    for (const [id, text] of Object.entries(deviceTasks[index])) {
      document.getElementById(id).textContent = text;
    }
  });
});

const canvas = document.querySelector('canvas');
function paintWaves() {
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  const scale = Math.min(devicePixelRatio, 2);
  canvas.width = width * scale;
  canvas.height = height * scale;
  const context = canvas.getContext('2d');
  if (!context) return;
  context.scale(scale, scale);
  const wash = context.createLinearGradient(0, height * .32, 0, height);
  wash.addColorStop(0, '#ffffff');
  wash.addColorStop(.74, '#e4f2ff');
  wash.addColorStop(1, '#f5f5f7');
  context.fillStyle = wash;
  context.fillRect(0, 0, width, height);
  const crest = document.querySelector('.demo').offsetTop;
  for (let line = 0; line < 105; line++) {
    const depth = line / 104;
    context.beginPath();
    for (let x = 0; x <= width + 3; x += 3) {
      const t = x / width;
      const edge = Math.pow(Math.abs(2 * t - 1), 1.7);
      const amplitude = Math.min(width * .16, 215);
      const angle = 9 * t - 3.8 * depth;
      const y = crest + 168 + depth * (height - crest) * .84 +
        amplitude * (Math.sin(angle) * .58 + Math.sin(15 * t + depth * 5) * .25 -
        edge * (1 - depth) * 1.1 + .45 * Math.cos(5 * t + depth * 3));
      context.lineTo(x, y);
    }
    context.strokeStyle = 'rgba(0,113,227,' + (.27 - depth * .2) + ')';
    context.lineWidth = .85;
    context.stroke();
  }
}
new ResizeObserver(paintWaves).observe(document.querySelector('.hero'));
