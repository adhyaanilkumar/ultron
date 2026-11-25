// T23 fixture: stays alive until killed (a live, unrelated lock holder).
setInterval(() => {}, 1000);
