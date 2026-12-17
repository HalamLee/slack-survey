const header = text => ({ type: 'header', text: { type: 'plain_text', text } });
const section = text => ({ type: 'section', text: { type: 'mrkdwn', text, verbatim: true } });
const image = (filename, alt_text) => ({
  type: 'image',
  image_url: 'https://raw.githubusercontent.com/HalamLee/slack-survey/main/docs/images/' + filename,
  alt_text
});

export function homeView() {
  return {
    type: 'home',
    blocks: [
      header('설문조사 사용법'),
      section('명령은 이 화면이 아니라 *채널의 메시지 입력창* 에 입력해요.'),
      header('설문에 답하기'),
      section("답을 고르고 '응답 제출'을 눌러야 저장돼요. 마감 전에는 '내 응답 보기·수정'에서 바꿀 수 있어요."),
      image('1-answer.png', '채널의 설문 메시지. 빨간 박스 1번은 답 고르는 곳, 2번은 응답 제출 버튼, 3번은 내 응답 보기·수정 버튼.'),
      header('양식 만들기'),
      section("`/설문조사 생성` 을 입력해요. 빈칸을 채우고 '양식 저장'을 누르면 미리보기가 열려요."),
      image('2-create.png', '새 양식 만들기 창. 빨간 박스 1번은 나만 보는 양식 이름, 2번은 모두가 보는 설문 제목, 3번은 질문과 선택지, 4번은 양식 저장 버튼.'),
      header('채널에 올리기'),
      section("설문을 올릴 채널에서 `/설문조사 게시` 를 입력해요. '미리보기'로 내용과 채널을 확인하고 '채널에 게시'를 눌러요."),
      image('3-publish.png', '위는 게시할 양식 선택 창, 아래는 양식 미리보기 창. 빨간 박스 1번은 미리보기 버튼, 2번은 채널에 게시 버튼.'),
      header('결과 보고 마감하기'),
      section("설문을 올린 채널에서 `/설문조사 결과` 를 입력해요. 설문이 여러 개면 목록에서 골라요. '설문 마감'을 누르면 응답을 더 받지 않아요."),
      image('4-result.png', '설문 응답 통계 창. 빨간 박스 1번은 선택지별 비율과 표 수, 2번은 설문 마감 버튼.'),
      header('자주 묻는 질문'),
      section("*누가 결과를 보나요?*\n기본은 만든 사람만 봐요. 만든 사람이 '모두'로 공개하면 다른 사람도 집계를 볼 수 있지만, 기타 의견 원문은 만든 사람만 봐요."),
      section('*익명인가요?*\n결과 화면에 응답자 이름은 나오지 않아요. 다만 참여자가 적거나 기타 의견에 개인 정보를 쓰면 누구인지 짐작할 수 있어요.'),
      section("*게시가 안 되나요?*\n그 채널에 '설문조사' 앱이 없을 수 있어요. PC에서 채널 이름 &gt; '에이전트 및 앱' 탭 &gt; '에이전트 및 앱 추가'로 앱을 넣고 다시 해 보세요."),
      section('<https://github.com/HalamLee/slack-survey#사용법|자세한 사용법 보기>')
    ]
  };
}
