export function sampleFb2() {
  return Buffer.from(`<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0"
      xmlns:l="http://www.w3.org/1999/xlink">
    <description>
      <title-info>
        <author><first-name>Ann</first-name><last-name>Lee</last-name></author>
        <book-title>Letter</book-title><lang>en</lang>
      </title-info>
      <src-title-info><book-title>Письмо</book-title><lang>ru</lang></src-title-info>
    </description>
    <body><section><title><p>One</p></title>
      <p>Look <emphasis>here</emphasis>.</p><image l:href="#pic"/>
      <section><title><p>Two</p></title><p>End.</p></section>
    </section></body>
    <binary id="pic" content-type="image/png">
      iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=
    </binary>
  </FictionBook>`);
}
