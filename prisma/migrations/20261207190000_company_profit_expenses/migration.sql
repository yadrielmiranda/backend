CREATE TABLE company_profit_expenses (
    id INTEGER NOT NULL AUTO_INCREMENT,
    requestKey CHAR(36) NOT NULL,
    `date` DATE NOT NULL,
    concept VARCHAR(200) NOT NULL,
    scope ENUM('AUTHENTIC','IMPACT_PLUS','SHARED') NOT NULL,
    amount DECIMAL(15,2) NOT NULL,
    authenticAmount DECIMAL(15,2) NOT NULL,
    impactPlusAmount DECIMAL(15,2) NOT NULL,
    recordedById INTEGER NOT NULL,
    createdAt DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    PRIMARY KEY (id),
    UNIQUE INDEX company_profit_expenses_requestKey_key (requestKey),
    INDEX company_profit_expenses_date_id_idx (`date`, id),
    CONSTRAINT company_profit_expenses_recordedById_fkey FOREIGN KEY (recordedById) REFERENCES `User`(id)
        ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT company_profit_expenses_split CHECK (
        amount > 0 AND amount = authenticAmount + impactPlusAmount AND
        ((scope = 'AUTHENTIC' AND authenticAmount > 0 AND impactPlusAmount = 0) OR
         (scope = 'IMPACT_PLUS' AND impactPlusAmount > 0 AND authenticAmount = 0) OR
         (scope = 'SHARED' AND impactPlusAmount > 0 AND authenticAmount > 0))
    )
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE company_profit_expense_allocations (
    expenseId INTEGER NOT NULL,
    beneficiary ENUM('DEALER','IMPACT_PLUS','YADRIEL','ANTHONY') NOT NULL,
    userId INTEGER NULL,
    amount DECIMAL(15,2) NOT NULL,
    PRIMARY KEY (expenseId, beneficiary),
    INDEX company_profit_expense_allocations_account_idx (userId, beneficiary, expenseId),
    CONSTRAINT company_profit_expense_allocations_expenseId_fkey FOREIGN KEY (expenseId) REFERENCES company_profit_expenses(id)
        ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT company_profit_expense_allocations_userId_fkey FOREIGN KEY (userId) REFERENCES `User`(id)
        ON DELETE RESTRICT ON UPDATE CASCADE,
    CONSTRAINT company_profit_expense_allocation_amount CHECK (amount >= 0 AND beneficiary <> 'DEALER')
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
