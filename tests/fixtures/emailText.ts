/** An email full of marks that Markdown would hide, or turn into something else. */
export const EMAIL_TEXT = String.raw`- *one* room for <client name>, see <https://example.com/a_b>
- [ ] ask about [[Rooms#3rd floor|the rooms]]
[the bank](https://example.org) &amp; \\server\share\_old
[https://bank.example](https://other.example)
[https://bank.example]: https://other.example
![chart](https://example.com/chart.png)
> # 2 chairs at 5*4 ~ snake_case __init__
3. Thanks
--
Alex, www.example.com, https://example.com/a_b?c=~d or https://example.com<br>

    ls *.txt`;

/** What the notes store for it, so that they show the email as it was sent. */
export const EMAIL_MARKDOWN = String.raw`\- \*one\* room for \<client name>, see <https://example.com/a_b>
\- \[ ] ask about \[\[Rooms#3rd floor|the rooms]]
\[the bank](https://example.org) \&amp; \\\server\share\\\_old
\[https://bank.example](https://other.example)
\[https://bank.example]: https://other.example
!\[chart](https://example.com/chart.png)
\> # 2 chairs at 5\*4 \~ snake_case \_\_init\_\_
3\. Thanks
\--
Alex, www.example.com, <https://example.com/a_b?c=~d> or <https://example.com>\<br>

    ls *.txt`;
