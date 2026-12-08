// Generated from actual solc ABI/AST by harness/megaeth/generate-publication-consent.ts.
export const learningResultsV5Abi = [
  {
    "type": "constructor",
    "inputs": [
      {
        "name": "selectedDirectory",
        "type": "address",
        "internalType": "address"
      },
      {
        "name": "expectedRuntime",
        "type": "bytes32",
        "internalType": "bytes32"
      },
      {
        "name": "community",
        "type": "bytes32",
        "internalType": "bytes32"
      }
    ],
    "stateMutability": "nonpayable"
  },
  {
    "type": "function",
    "name": "CORRECTION_DOMAIN",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "bytes32",
        "internalType": "bytes32"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "EPOCH_START",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "uint256",
        "internalType": "uint256"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "KARAOKE",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "uint8",
        "internalType": "uint8"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "MAX_LINES",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "uint16",
        "internalType": "uint16"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "MAX_SOURCE_LINES",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "uint16",
        "internalType": "uint16"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "PERIOD_SECONDS",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "uint256",
        "internalType": "uint256"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "RESULT_DOMAIN",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "bytes32",
        "internalType": "bytes32"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "STUDY",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "uint8",
        "internalType": "uint8"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "VERSION",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "uint8",
        "internalType": "uint8"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "activatePolicy",
    "inputs": [
      {
        "name": "activity",
        "type": "uint8",
        "internalType": "uint8"
      },
      {
        "name": "policy",
        "type": "bytes32",
        "internalType": "bytes32"
      },
      {
        "name": "uri",
        "type": "string",
        "internalType": "string"
      },
      {
        "name": "period",
        "type": "uint64",
        "internalType": "uint64"
      },
      {
        "name": "expectedConfigurationRevision",
        "type": "uint64",
        "internalType": "uint64"
      }
    ],
    "outputs": [],
    "stateMutability": "nonpayable"
  },
  {
    "type": "function",
    "name": "commitmentOf",
    "inputs": [
      {
        "name": "r",
        "type": "tuple",
        "internalType": "struct LearningResultsV5.Result",
        "components": [
          {
            "name": "sessionId",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "learner",
            "type": "address",
            "internalType": "address"
          },
          {
            "name": "song",
            "type": "tuple",
            "internalType": "struct LearningResultsV5.Song",
            "components": [
              {
                "name": "chainId",
                "type": "uint256",
                "internalType": "uint256"
              },
              {
                "name": "posts",
                "type": "address",
                "internalType": "address"
              },
              {
                "name": "communityId",
                "type": "bytes32",
                "internalType": "bytes32"
              },
              {
                "name": "postId",
                "type": "bytes32",
                "internalType": "bytes32"
              }
            ]
          },
          {
            "name": "contentRevision",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "exercisesHash",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "linesTotal",
            "type": "uint16",
            "internalType": "uint16"
          },
          {
            "name": "activity",
            "type": "uint8",
            "internalType": "uint8"
          },
          {
            "name": "grader",
            "type": "address",
            "internalType": "address"
          },
          {
            "name": "scoringPolicy",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "qualificationPolicy",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "startedAt",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "completedAt",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "status",
            "type": "uint8",
            "internalType": "uint8"
          },
          {
            "name": "revision",
            "type": "uint32",
            "internalType": "uint32"
          },
          {
            "name": "supersedes",
            "type": "bytes32",
            "internalType": "bytes32"
          }
        ]
      },
      {
        "name": "outcomes",
        "type": "bytes",
        "internalType": "bytes"
      }
    ],
    "outputs": [
      {
        "name": "",
        "type": "bytes32",
        "internalType": "bytes32"
      }
    ],
    "stateMutability": "pure"
  },
  {
    "type": "function",
    "name": "commitments",
    "inputs": [
      {
        "name": "",
        "type": "bytes32",
        "internalType": "bytes32"
      }
    ],
    "outputs": [
      {
        "name": "",
        "type": "bytes32",
        "internalType": "bytes32"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "communityId",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "bytes32",
        "internalType": "bytes32"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "correct",
    "inputs": [
      {
        "name": "previous",
        "type": "tuple",
        "internalType": "struct LearningResultsV5.Result",
        "components": [
          {
            "name": "sessionId",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "learner",
            "type": "address",
            "internalType": "address"
          },
          {
            "name": "song",
            "type": "tuple",
            "internalType": "struct LearningResultsV5.Song",
            "components": [
              {
                "name": "chainId",
                "type": "uint256",
                "internalType": "uint256"
              },
              {
                "name": "posts",
                "type": "address",
                "internalType": "address"
              },
              {
                "name": "communityId",
                "type": "bytes32",
                "internalType": "bytes32"
              },
              {
                "name": "postId",
                "type": "bytes32",
                "internalType": "bytes32"
              }
            ]
          },
          {
            "name": "contentRevision",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "exercisesHash",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "linesTotal",
            "type": "uint16",
            "internalType": "uint16"
          },
          {
            "name": "activity",
            "type": "uint8",
            "internalType": "uint8"
          },
          {
            "name": "grader",
            "type": "address",
            "internalType": "address"
          },
          {
            "name": "scoringPolicy",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "qualificationPolicy",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "startedAt",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "completedAt",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "status",
            "type": "uint8",
            "internalType": "uint8"
          },
          {
            "name": "revision",
            "type": "uint32",
            "internalType": "uint32"
          },
          {
            "name": "supersedes",
            "type": "bytes32",
            "internalType": "bytes32"
          }
        ]
      },
      {
        "name": "oldOutcomes",
        "type": "bytes",
        "internalType": "bytes"
      },
      {
        "name": "outcomes",
        "type": "bytes",
        "internalType": "bytes"
      },
      {
        "name": "status",
        "type": "uint8",
        "internalType": "uint8"
      },
      {
        "name": "reasonHash",
        "type": "bytes32",
        "internalType": "bytes32"
      },
      {
        "name": "expectedConfigurationRevision",
        "type": "uint64",
        "internalType": "uint64"
      }
    ],
    "outputs": [],
    "stateMutability": "nonpayable"
  },
  {
    "type": "function",
    "name": "directory",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "address",
        "internalType": "contract ICommunityDirectoryV1"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "directoryRuntimeHash",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "bytes32",
        "internalType": "bytes32"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "graders",
    "inputs": [
      {
        "name": "",
        "type": "address",
        "internalType": "address"
      },
      {
        "name": "",
        "type": "uint8",
        "internalType": "uint8"
      }
    ],
    "outputs": [
      {
        "name": "",
        "type": "bool",
        "internalType": "bool"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "invalidate",
    "inputs": [
      {
        "name": "previous",
        "type": "tuple",
        "internalType": "struct LearningResultsV5.Result",
        "components": [
          {
            "name": "sessionId",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "learner",
            "type": "address",
            "internalType": "address"
          },
          {
            "name": "song",
            "type": "tuple",
            "internalType": "struct LearningResultsV5.Song",
            "components": [
              {
                "name": "chainId",
                "type": "uint256",
                "internalType": "uint256"
              },
              {
                "name": "posts",
                "type": "address",
                "internalType": "address"
              },
              {
                "name": "communityId",
                "type": "bytes32",
                "internalType": "bytes32"
              },
              {
                "name": "postId",
                "type": "bytes32",
                "internalType": "bytes32"
              }
            ]
          },
          {
            "name": "contentRevision",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "exercisesHash",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "linesTotal",
            "type": "uint16",
            "internalType": "uint16"
          },
          {
            "name": "activity",
            "type": "uint8",
            "internalType": "uint8"
          },
          {
            "name": "grader",
            "type": "address",
            "internalType": "address"
          },
          {
            "name": "scoringPolicy",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "qualificationPolicy",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "startedAt",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "completedAt",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "status",
            "type": "uint8",
            "internalType": "uint8"
          },
          {
            "name": "revision",
            "type": "uint32",
            "internalType": "uint32"
          },
          {
            "name": "supersedes",
            "type": "bytes32",
            "internalType": "bytes32"
          }
        ]
      },
      {
        "name": "outcomes",
        "type": "bytes",
        "internalType": "bytes"
      },
      {
        "name": "reason",
        "type": "bytes32",
        "internalType": "bytes32"
      },
      {
        "name": "expectedConfigurationRevision",
        "type": "uint64",
        "internalType": "uint64"
      }
    ],
    "outputs": [],
    "stateMutability": "nonpayable"
  },
  {
    "type": "function",
    "name": "isAdmitted",
    "inputs": [],
    "outputs": [
      {
        "name": "",
        "type": "bool",
        "internalType": "bool"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "periodOf",
    "inputs": [
      {
        "name": "timestamp",
        "type": "uint64",
        "internalType": "uint64"
      }
    ],
    "outputs": [
      {
        "name": "",
        "type": "uint64",
        "internalType": "uint64"
      }
    ],
    "stateMutability": "pure"
  },
  {
    "type": "function",
    "name": "policyFor",
    "inputs": [
      {
        "name": "activity",
        "type": "uint8",
        "internalType": "uint8"
      },
      {
        "name": "period",
        "type": "uint64",
        "internalType": "uint64"
      }
    ],
    "outputs": [
      {
        "name": "",
        "type": "bytes32",
        "internalType": "bytes32"
      }
    ],
    "stateMutability": "view"
  },
  {
    "type": "function",
    "name": "publish",
    "inputs": [
      {
        "name": "r",
        "type": "tuple",
        "internalType": "struct LearningResultsV5.Result",
        "components": [
          {
            "name": "sessionId",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "learner",
            "type": "address",
            "internalType": "address"
          },
          {
            "name": "song",
            "type": "tuple",
            "internalType": "struct LearningResultsV5.Song",
            "components": [
              {
                "name": "chainId",
                "type": "uint256",
                "internalType": "uint256"
              },
              {
                "name": "posts",
                "type": "address",
                "internalType": "address"
              },
              {
                "name": "communityId",
                "type": "bytes32",
                "internalType": "bytes32"
              },
              {
                "name": "postId",
                "type": "bytes32",
                "internalType": "bytes32"
              }
            ]
          },
          {
            "name": "contentRevision",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "exercisesHash",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "linesTotal",
            "type": "uint16",
            "internalType": "uint16"
          },
          {
            "name": "activity",
            "type": "uint8",
            "internalType": "uint8"
          },
          {
            "name": "grader",
            "type": "address",
            "internalType": "address"
          },
          {
            "name": "scoringPolicy",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "qualificationPolicy",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "startedAt",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "completedAt",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "status",
            "type": "uint8",
            "internalType": "uint8"
          },
          {
            "name": "revision",
            "type": "uint32",
            "internalType": "uint32"
          },
          {
            "name": "supersedes",
            "type": "bytes32",
            "internalType": "bytes32"
          }
        ]
      },
      {
        "name": "outcomes",
        "type": "bytes",
        "internalType": "bytes"
      },
      {
        "name": "expectedConfigurationRevision",
        "type": "uint64",
        "internalType": "uint64"
      }
    ],
    "outputs": [],
    "stateMutability": "nonpayable"
  },
  {
    "type": "function",
    "name": "setEligibility",
    "inputs": [
      {
        "name": "learner",
        "type": "address",
        "internalType": "address"
      },
      {
        "name": "eligible",
        "type": "bool",
        "internalType": "bool"
      },
      {
        "name": "effectiveAt",
        "type": "uint64",
        "internalType": "uint64"
      },
      {
        "name": "reason",
        "type": "bytes32",
        "internalType": "bytes32"
      },
      {
        "name": "expectedConfigurationRevision",
        "type": "uint64",
        "internalType": "uint64"
      }
    ],
    "outputs": [],
    "stateMutability": "nonpayable"
  },
  {
    "type": "function",
    "name": "setGrader",
    "inputs": [
      {
        "name": "grader",
        "type": "address",
        "internalType": "address"
      },
      {
        "name": "activity",
        "type": "uint8",
        "internalType": "uint8"
      },
      {
        "name": "allowed",
        "type": "bool",
        "internalType": "bool"
      },
      {
        "name": "expectedConfigurationRevision",
        "type": "uint64",
        "internalType": "uint64"
      }
    ],
    "outputs": [],
    "stateMutability": "nonpayable"
  },
  {
    "type": "event",
    "name": "EligibilityChangedV5",
    "inputs": [
      {
        "name": "learner",
        "type": "address",
        "indexed": true,
        "internalType": "address"
      },
      {
        "name": "eligible",
        "type": "bool",
        "indexed": false,
        "internalType": "bool"
      },
      {
        "name": "effectiveAt",
        "type": "uint64",
        "indexed": false,
        "internalType": "uint64"
      },
      {
        "name": "reasonCode",
        "type": "bytes32",
        "indexed": false,
        "internalType": "bytes32"
      }
    ],
    "anonymous": false
  },
  {
    "type": "event",
    "name": "GraderSetV5",
    "inputs": [
      {
        "name": "grader",
        "type": "address",
        "indexed": true,
        "internalType": "address"
      },
      {
        "name": "activity",
        "type": "uint8",
        "indexed": true,
        "internalType": "uint8"
      },
      {
        "name": "allowed",
        "type": "bool",
        "indexed": false,
        "internalType": "bool"
      },
      {
        "name": "configurationRevision",
        "type": "uint64",
        "indexed": false,
        "internalType": "uint64"
      }
    ],
    "anonymous": false
  },
  {
    "type": "event",
    "name": "PolicyActivatedV5",
    "inputs": [
      {
        "name": "activity",
        "type": "uint8",
        "indexed": true,
        "internalType": "uint8"
      },
      {
        "name": "policyHash",
        "type": "bytes32",
        "indexed": true,
        "internalType": "bytes32"
      },
      {
        "name": "policyURI",
        "type": "string",
        "indexed": false,
        "internalType": "string"
      },
      {
        "name": "effectivePeriod",
        "type": "uint64",
        "indexed": false,
        "internalType": "uint64"
      },
      {
        "name": "clockVersion",
        "type": "uint8",
        "indexed": false,
        "internalType": "uint8"
      },
      {
        "name": "configurationRevision",
        "type": "uint64",
        "indexed": false,
        "internalType": "uint64"
      }
    ],
    "anonymous": false
  },
  {
    "type": "event",
    "name": "ResultCorrectedV5",
    "inputs": [
      {
        "name": "sessionId",
        "type": "bytes32",
        "indexed": true,
        "internalType": "bytes32"
      },
      {
        "name": "correctionId",
        "type": "bytes32",
        "indexed": true,
        "internalType": "bytes32"
      },
      {
        "name": "previousCommitment",
        "type": "bytes32",
        "indexed": false,
        "internalType": "bytes32"
      },
      {
        "name": "correctedCommitment",
        "type": "bytes32",
        "indexed": false,
        "internalType": "bytes32"
      },
      {
        "name": "reasonHash",
        "type": "bytes32",
        "indexed": false,
        "internalType": "bytes32"
      }
    ],
    "anonymous": false
  },
  {
    "type": "event",
    "name": "ResultInvalidatedV5",
    "inputs": [
      {
        "name": "sessionId",
        "type": "bytes32",
        "indexed": true,
        "internalType": "bytes32"
      },
      {
        "name": "revision",
        "type": "uint32",
        "indexed": true,
        "internalType": "uint32"
      },
      {
        "name": "reason",
        "type": "bytes32",
        "indexed": false,
        "internalType": "bytes32"
      },
      {
        "name": "correctionId",
        "type": "bytes32",
        "indexed": false,
        "internalType": "bytes32"
      }
    ],
    "anonymous": false
  },
  {
    "type": "event",
    "name": "ResultPublishedV5",
    "inputs": [
      {
        "name": "sessionId",
        "type": "bytes32",
        "indexed": true,
        "internalType": "bytes32"
      },
      {
        "name": "learner",
        "type": "address",
        "indexed": true,
        "internalType": "address"
      },
      {
        "name": "revision",
        "type": "uint32",
        "indexed": true,
        "internalType": "uint32"
      },
      {
        "name": "result",
        "type": "tuple",
        "indexed": false,
        "internalType": "struct LearningResultsV5.Result",
        "components": [
          {
            "name": "sessionId",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "learner",
            "type": "address",
            "internalType": "address"
          },
          {
            "name": "song",
            "type": "tuple",
            "internalType": "struct LearningResultsV5.Song",
            "components": [
              {
                "name": "chainId",
                "type": "uint256",
                "internalType": "uint256"
              },
              {
                "name": "posts",
                "type": "address",
                "internalType": "address"
              },
              {
                "name": "communityId",
                "type": "bytes32",
                "internalType": "bytes32"
              },
              {
                "name": "postId",
                "type": "bytes32",
                "internalType": "bytes32"
              }
            ]
          },
          {
            "name": "contentRevision",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "exercisesHash",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "linesTotal",
            "type": "uint16",
            "internalType": "uint16"
          },
          {
            "name": "activity",
            "type": "uint8",
            "internalType": "uint8"
          },
          {
            "name": "grader",
            "type": "address",
            "internalType": "address"
          },
          {
            "name": "scoringPolicy",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "qualificationPolicy",
            "type": "bytes32",
            "internalType": "bytes32"
          },
          {
            "name": "startedAt",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "completedAt",
            "type": "uint64",
            "internalType": "uint64"
          },
          {
            "name": "status",
            "type": "uint8",
            "internalType": "uint8"
          },
          {
            "name": "revision",
            "type": "uint32",
            "internalType": "uint32"
          },
          {
            "name": "supersedes",
            "type": "bytes32",
            "internalType": "bytes32"
          }
        ]
      },
      {
        "name": "outcomes",
        "type": "bytes",
        "indexed": false,
        "internalType": "bytes"
      },
      {
        "name": "commitment",
        "type": "bytes32",
        "indexed": false,
        "internalType": "bytes32"
      },
      {
        "name": "publisher",
        "type": "address",
        "indexed": false,
        "internalType": "address"
      },
      {
        "name": "configurationRevision",
        "type": "uint64",
        "indexed": false,
        "internalType": "uint64"
      }
    ],
    "anonymous": false
  },
  {
    "type": "error",
    "name": "InvalidSource",
    "inputs": []
  },
  {
    "type": "error",
    "name": "StaleRevision",
    "inputs": []
  },
  {
    "type": "error",
    "name": "Unauthorized",
    "inputs": []
  }
] as const;
export const learningResultsV5Build = {
  "schema": "pirate.publication-build/1",
  "contract": "LearningResultsV5",
  "compiler": "0.8.30+commit.73712a01",
  "evmVersion": "cancun",
  "optimizerRuns": 200,
  "viaIR": false,
  "abiSha256": "0xf50d7389cb686fc4622014470148455969df004978639aebf0cb0e85b5f53f57",
  "runtimeTemplateHash": "0xd41f9dc386c517a4e4f8795e74dd2955644ef0857207328ed47256629031439c",
  "runtimeBytes": 11571,
  "immutableReferences": {
    "7345": [
      {
        "start": 667,
        "length": 32
      },
      {
        "start": 1415,
        "length": 32
      },
      {
        "start": 2161,
        "length": 32
      },
      {
        "start": 6785,
        "length": 32
      }
    ],
    "7348": [
      {
        "start": 756,
        "length": 32
      },
      {
        "start": 1322,
        "length": 32
      },
      {
        "start": 1453,
        "length": 32
      },
      {
        "start": 6672,
        "length": 32
      },
      {
        "start": 6823,
        "length": 32
      }
    ],
    "7350": [
      {
        "start": 486,
        "length": 32
      },
      {
        "start": 1355,
        "length": 32
      },
      {
        "start": 6705,
        "length": 32
      }
    ]
  },
  "sources": {
    "contracts/LearningResultsV5.sol": {
      "keccak256": "0xec47aa94e1822cbfb2a56e1b6b04e4096e2c8d8d8ab384b30bcf742737add958",
      "license": "UNLICENSED",
      "urls": [
        "bzz-raw://f43662b0576eee9adf477df3527315b7a1132adbcd9b6dd0cb722b703aa640d5",
        "dweb:/ipfs/QmWjDLZCQe6YPgtJM2TnttzmVWe5WDacDZw8WZ1xphXmt9"
      ]
    },
    "contracts/interfaces/community/ICommunityDirectoryV1.sol": {
      "keccak256": "0xb620d0288bf64dc50aeb08445c9ded516e824730cfb902355c2028a843afe897",
      "license": "UNLICENSED",
      "urls": [
        "bzz-raw://71ebc28636aef8ec5d18ad4dbfde18cc7f6f809e0bcb3fae201e274ef7394203",
        "dweb:/ipfs/QmNf3LWJy6YeSBgegWQUjjDbTGgsr8LkJWLE4PdNMTd14C"
      ]
    }
  }
} as const;
export const learningResultsV5RuntimeTemplate = "0x608060405234801561000f575f5ffd5b5060043610610153575f3560e01c8063839df945116100bf578063dd49979b11610079578063dd49979b14610354578063e31f62e314610367578063e7e370861461037a578063ee904cb5146103a1578063f8ef05f5146103b4578063ffa1ad74146103c7575f5ffd5b8063839df945146102bd5780639aeffb83146102dc578063c41c2f24146102ef578063d025d3aa1461032e578063d2fd4b4814610337578063d7ddd0331461034a575f5ffd5b80634ccae0b3116101105780634ccae0b31461022157806356299fd61461024c57806358a512831461025457806363dcc1f81461025c57806378efb5c41461026f5780637f50861a14610296575f5ffd5b8063012bf24a14610157578063049b5edb146101785780631a6d00ec1461018d5780633b0a93dc146101a7578063448a975d146101e157806346d62a6314610216575b5f5ffd5b6101606107d081565b60405161ffff90911681526020015b60405180910390f35b61018b61018636600461203f565b6103cf565b005b610195600181565b60405160ff909116815260200161016f565b6101d16101b5366004612096565b5f60208181529281526040808220909352908152205460ff1681565b604051901515815260200161016f565b6102087f000000000000000000000000000000000000000000000000000000000000000081565b60405190815260200161016f565b610208636ae7701081565b61023461022f3660046120c9565b6104ac565b6040516001600160401b03909116815260200161016f565b6101d1610524565b610195600281565b61018b61026a36600461213f565b61066e565b6102087fe2c61f721e74cc9550ff2dd69ff27ea04e9b6e2a1206601b97754a6d63bdc22181565b6102087f000000000000000000000000000000000000000000000000000000000000000081565b6102086102cb366004612199565b60016020525f908152604090205481565b61018b6102ea3660046121b0565b610a85565b6103167f000000000000000000000000000000000000000000000000000000000000000081565b6040516001600160a01b03909116815260200161016f565b6101606101f481565b610208610345366004612262565b610d23565b6102086201518081565b61018b610362366004612297565b610ddc565b61018b610375366004612314565b610fce565b6102087f2031008490cc13c7a513165b906099370998943cdc0000220546aa0da765e04e81565b6102086103af3660046125ee565b6111fa565b61018b6103c236600461267b565b61124e565b610195600581565b6103d8816112b4565b6001600160a01b0384166104245760405162461bcd60e51b815260206004820152600e60248201526d34b73b30b634b22fb3b930b232b960911b60448201526064015b60405180910390fd5b61042d836112ec565b6001600160a01b0384165f8181526020818152604080832060ff881680855290835292819020805460ff191687151590811790915581519081526001600160401b038616928101929092529192917fcc03a153b190db1f26ba803c36dffc89225cdb97b7d164a6be583289758d4ae4910160405180910390a350505050565b5f636ae77010826001600160401b031610156104f95760405162461bcd60e51b815260206004820152600c60248201526b0c4caccdee4cabecae0dec6d60a31b604482015260640161041b565b62015180610514636ae770106001600160401b0385166126e5565b61051e91906126f8565b92915050565b5f61056f7f00000000000000000000000000000000000000000000000000000000000000007f0000000000000000000000000000000000000000000000000000000000000000611344565b61057857505f90565b604051635cee23db60e01b81527f000000000000000000000000000000000000000000000000000000000000000060048201527f00000000000000000000000000000000000000000000000000000000000000006001600160a01b031690635cee23db906024015f60405180830381865afa92505050801561061b57506040513d5f823e601f3d908101601f191682016040526106189190810190612899565b60015b61062457505f90565b60408101516001600160401b03161580159061064d57506060810151516001600160a01b031615155b8015610668575060608082015101516001600160a01b031630145b91505090565b61068961068361014086016101208701612977565b82611379565b61069b61016085016101408601612990565b6001600160a01b0316336001600160a01b0316146106e85760405162461bcd60e51b815260206004820152600a6024820152693737ba2fb3b930b232b960b11b604482015260640161041b565b6106fa610220850161020086016129ab565b63ffffffff1660011480156107125750610220840135155b801561072b575083355f90815260016020526040902054155b61076f5760405162461bcd60e51b8152602060048201526015602482015274323ab83634b1b0ba32afb7b92fb932bb34b9b4b7b760591b604482015260640161041b565b6107816101c085016101a086016120c9565b6001600160401b031661079c6101e086016101c087016120c9565b6001600160401b0316101580156107cd5750426107c16101e086016101c087016120c9565b6001600160401b031611155b6108085760405162461bcd60e51b815260206004820152600c60248201526b696e76616c69645f74696d6560a01b604482015260640161041b565b83351580159061083057505f6108246040860160208701612990565b6001600160a01b031614155b801561085457505f6108486080860160608701612990565b6001600160a01b031614155b80156108635750604084013515155b8015610892575060808401357f0000000000000000000000000000000000000000000000000000000000000000145b80156108a1575060a084013515155b80156108b0575060c084013515155b80156108c0575061016084013515155b6108fe5760405162461bcd60e51b815260206004820152600f60248201526e1a5b9d985b1a5917d8dbdb9d195e1d608a1b604482015260640161041b565b61092861091361014086016101208701612977565b61034561022f6101e088016101c089016120c9565b8461018001351461096a5760405162461bcd60e51b815260206004820152600c60248201526b77726f6e675f706f6c69637960a01b604482015260640161041b565b600161097e61020086016101e08701612977565b60ff16101580156109a45750600461099e61020086016101e08701612977565b60ff1611155b6109ea5760405162461bcd60e51b8152602060048201526017602482015276696e76616c69645f7465726d696e616c5f73746174757360481b604482015260640161041b565b610a2f6109ff61014086016101208701612977565b610a1161020087016101e08801612977565b610a23610120880161010089016129c4565b8760e001358787611423565b610a7e610a41368690038601866129dd565b84848080601f0160208091040260200160405190810160405280939291908181526020018383808284375f920191909152508692506118c6915050565b5050505050565b610a9a6106836101408a016101208b01612977565b610aa5888888611950565b60018360ff1610158015610abd575060048360ff1611155b610b035760405162461bcd60e51b8152602060048201526017602482015276696e76616c69645f7465726d696e616c5f73746174757360481b604482015260640161041b565b610b37610b186101408a016101208b01612977565b84610b2b6101208c016101008d016129c4565b8b60e001358989611423565b8686604051610b479291906129f8565b60405180910390208585604051610b5f9291906129f8565b6040518091039020141580610b8b5750610b8161020089016101e08a01612977565b60ff168360ff1614155b610bc35760405162461bcd60e51b81526020600482015260096024820152686e6f5f6368616e676560b81b604482015260640161041b565b5f610bd3368a90038a018a6129dd565b6101a081018051919250610be682612a07565b63ffffffff1690525088355f908152600160209081526040808320546101c085015260ff87166101808501528051601f8901839004830281018301909152878152610c4f918491908a908a90819084018382808284375f920191909152508892506118c6915050565b82516101a08401516101c0850151604080517f2031008490cc13c7a513165b906099370998943cdc0000220546aa0da765e04e60208201529081019390935263ffffffff9091166060830152608082015260a0810182905260c081018690529091505f9060e00160408051601f19818403018152828252805160209182012086516101c0880151855291840186905291830188905290925082917fadbf0fdaffde85cd254ffa5b100623451ae25b0fdbab1f98c828b23bbca11c259060600160405180910390a35050505050505050505050565b5f610d2d836112ec565b60ff83165f90815260026020526040902080545b8015610dd2576001600160401b03841682610d5d6001846126e5565b81548110610d6d57610d6d612a2b565b5f9182526020909120600160029092020101546001600160401b031611610dc25781610d9a6001836126e5565b81548110610daa57610daa612a2b565b905f5260205f2090600202015f01549250505061051e565b610dcb81612a3f565b9050610d41565b505f949350505050565b610de5816112b4565b610dee866112ec565b60ff86165f9081526002602052604090208515801590610e435750636ae770104210610e355762015180610e26636ae77010426126e5565b610e3091906126f8565b610e37565b5f5b836001600160401b0316115b610e8f5760405162461bcd60e51b815260206004820152601a60248201527f61637469766174696f6e5f6e6f745f70726f7370656374697665000000000000604482015260640161041b565b80541580610edb575080548190610ea8906001906126e5565b81548110610eb857610eb8612a2b565b5f9182526020909120600160029092020101546001600160401b03908116908416115b610f275760405162461bcd60e51b815260206004820152601960248201527f61637469766174696f6e5f6e6f745f696e6372656173696e6700000000000000604482015260640161041b565b6040805180820182528781526001600160401b0385811660208084019182528554600180820188555f88815292909220945160029091029094019384559051928101805467ffffffffffffffff1916939092169290921790559051879160ff8a16917f821b0534c35736f4fb0d5c3ad63a2e3ab6a449e1eaa2837901974bd8d7c3fbc691610fbd918a918a918a91908a90612a54565b60405180910390a350505050505050565b610fe361068361014087016101208801612977565b610fee858585611950565b61100061020086016101e08701612977565b60ff1660051415801561101257508115155b6110555760405162461bcd60e51b815260206004820152601460248201527334b73b30b634b22fb4b73b30b634b230ba34b7b760611b604482015260640161041b565b5f611065368790038701876129dd565b6101a08101805191925061107882612a07565b63ffffffff1690525085355f908152600160209081526040808320546101c085015260056101808501528051601f88018390048302810183019091528681526110df9184919089908990819084018382808284375f920191909152508892506118c6915050565b82516101a08401516101c0850151604080517f2031008490cc13c7a513165b906099370998943cdc0000220546aa0da765e04e60208201529081019390935263ffffffff9091166060830152608082015260a0810182905260c081018690529091505f9060e00160408051601f19818403018152828252805160209182012086516101c0880151855291840186905291830188905290925082917fadbf0fdaffde85cd254ffa5b100623451ae25b0fdbab1f98c828b23bbca11c259060600160405180910390a36101a08301518351604080518881526020810185905263ffffffff909316927fa8f9c5084b3347ffb10a51abee2ae0e710fa8f4c9d2b58eeec129a037986d0d5910160405180910390a35050505050505050565b5f7fe2c61f721e74cc9550ff2dd69ff27ea04e9b6e2a1206601b97754a6d63bdc221838360405160200161123093929190612bef565b60405160208183030381529060405280519060200120905092915050565b611257816112b4565b6040805185151581526001600160401b03851660208201529081018390526001600160a01b038616907f0644d946785d4656bb3d5b4e37ad66c67d189d23cbe37873b93724763eb9b4999060600160405180910390a25050505050565b336112be82611a03565b60600151516001600160a01b0316146112e9576040516282b42960e81b815260040160405180910390fd5b50565b60ff811660011480611301575060ff81166002145b6112e95760405162461bcd60e51b8152602060048201526014602482015273756e737570706f727465645f616374697669747960601b604482015260640161041b565b5f6001600160a01b0383163b1580159061135d57508115155b8015611372575081836001600160a01b03163f145b9392505050565b611382826112ec565b5f61138c82611a03565b606001516020015190506001600160a01b038116158015906113b65750336001600160a01b038216145b80156113db5750335f9081526020818152604080832060ff8088168552925290912054165b61141e5760405162461bcd60e51b81526020600482015260146024820152733737ba2fb83ab13634b9b432b92fb3b930b232b960611b604482015260640161041b565b505050565b5f1960ff87160161143f5761143a84848484611bce565b6118be565b60ff86166002146114895760405162461bcd60e51b8152602060048201526014602482015273756e737570706f727465645f616374697669747960601b604482015260640161041b565b60048461ffff16101580156114a35750600a8461ffff1611155b80156114bc57506114b961ffff85166003612c20565b81145b6114fb5760405162461bcd60e51b815260206004820152601060248201526f696e76616c69645f636f76657261676560801b604482015260640161041b565b5f61150b61ffff86166002612c20565b6001600160401b0381111561152257611522612385565b6040519080825280601f01601f19166020018201604052801561154c576020820181803683370190505b5090505f8561ffff166001600160401b0381111561156c5761156c612385565b604051908082528060200260200182016040528015611595578160200160208202803683370190505b5090505f5b8661ffff16811015611873575f6115b2826003612c20565b90505f8682876115c3826002612c37565b926115d093929190612c4a565b6115d991612c71565b60f01c905080158015906115f357506107d061ffff821611155b6116385760405162461bcd60e51b81526020600482015260166024820152751a5b9d985b1a5917dcdbdd5c98d957dbdc991a5b985b60521b604482015260640161041b565b5f5b838110156116af578161ffff1685828151811061165957611659612a2b565b602002602001015161ffff16036116a75760405162461bcd60e51b81526020600482015260126024820152716475706c69636174655f657865726369736560701b604482015260640161041b565b60010161163a565b50808484815181106116c3576116c3612a2b565b602002602001019061ffff16908161ffff16815250508686838181106116eb576116eb612a2b565b9050013560f81c60f81b858460026117039190612c20565b8151811061171357611713612a2b565b60200101906001600160f81b03191690815f1a9053508686611736846001612c37565b81811061174557611745612a2b565b9050013560f81c60f81b8584600261175d9190612c20565b611768906001612c37565b8151811061177857611778612a2b565b60200101906001600160f81b03191690815f1a9053505f878761179c856002612c37565b8181106117ab576117ab612a2b565b919091013560f81c915050600181108015906117cb575060058160ff1611155b61180f5760405162461bcd60e51b8152602060048201526015602482015274696e76616c69645f73747564795f6f7574636f6d6560581b604482015260640161041b565b8a60ff166001141580611826575060028160ff1611155b6118655760405162461bcd60e51b815260206004820152601060248201526f696e636f6d706c6574655f737475647960801b604482015260640161041b565b50505080600101905061159a565b508151602083012085146118bb5760405162461bcd60e51b815260206004820152600f60248201526e77726f6e675f65786572636973657360881b604482015260640161041b565b50505b505050505050565b5f6118d184846111fa565b90508060015f865f015181526020019081526020015f2081905550836101a0015163ffffffff1684602001516001600160a01b0316855f01517fd03a61234a393a33d7fb2e1978c4e05dc1a74ce89275604194c98748fbec32478787863389604051611941959493929190612ca9565b60405180910390a49392505050565b82355f90815260016020526040902054158015906119c857506119b661197b368590038501856129dd565b83838080601f0160208091040260200160405190810160405280939291908181526020018383808284375f920191909152506111fa92505050565b83355f90815260016020526040902054145b61141e5760405162461bcd60e51b815260206004820152600c60248201526b1cdd185b1957dc995cdd5b1d60a21b604482015260640161041b565b611a0b611f0c565b611a557f00000000000000000000000000000000000000000000000000000000000000007f0000000000000000000000000000000000000000000000000000000000000000611344565b611a7257604051638154374b60e01b815260040160405180910390fd5b604051635cee23db60e01b81527f000000000000000000000000000000000000000000000000000000000000000060048201527f00000000000000000000000000000000000000000000000000000000000000006001600160a01b031690635cee23db906024015f60405180830381865afa925050508015611b1557506040513d5f823e601f3d908101601f19168201604052611b129190810190612899565b60015b611b3257604051638154374b60e01b815260040160405180910390fd5b905060408101516001600160401b03161580611b5a57506060810151516001600160a01b0316155b80611b75575060608082015101516001600160a01b03163014155b15611b9357604051638154374b60e01b815260040160405180910390fd5b816001600160401b031681604001516001600160401b031614611bc95760405163817e79d160e01b815260040160405180910390fd5b919050565b5f8461ffff16118015611be757506101f461ffff851611155b8015611c005750611bfd61ffff85166005612c20565b81145b611c3f5760405162461bcd60e51b815260206004820152601060248201526f696e76616c69645f636f76657261676560801b604482015260640161041b565b5f611c4f61ffff86166002612c20565b6001600160401b03811115611c6657611c66612385565b6040519080825280601f01601f191660200182016040528015611c90576020820181803683370190505b5090505f5b8561ffff16811015611ec4575f611cad826005612c20565b90505f858286611cbe826002612c37565b92611ccb93929190612c4a565b611cd491612c71565b60f01c9050611ce4836001612c37565b8161ffff1614611d265760405162461bcd60e51b815260206004820152600d60248201526c34b73b30b634b22fb7b93232b960991b604482015260640161041b565b858583818110611d3857611d38612a2b565b9050013560f81c60f81b84846002611d509190612c20565b81518110611d6057611d60612a2b565b60200101906001600160f81b03191690815f1a9053508585611d83846001612c37565b818110611d9257611d92612a2b565b9050013560f81c60f81b84846002611daa9190612c20565b611db5906001612c37565b81518110611dc557611dc5612a2b565b60200101906001600160f81b03191690815f1a9053505f8686611de9856002612c37565b818110611df857611df8612a2b565b919091013560f81c91505f90508787611e12866003612c37565b90611e1e876005612c37565b92611e2b93929190612c4a565b611e3491612c71565b60f01c905060018260ff1610158015611e51575060058260ff1611155b8015611e7957508160ff16600114611e6e5761ffff811615611e79565b6127108161ffff1611155b611eb55760405162461bcd60e51b815260206004820152600d60248201526c696e76616c69645f677261646560981b604482015260640161041b565b50505050806001019050611c95565b50805160208201208414610a7e5760405162461bcd60e51b815260206004820152600f60248201526e77726f6e675f65786572636973657360881b604482015260640161041b565b6040518061010001604052805f6001600160a01b031681526020015f81526020015f6001600160401b03168152602001611f946040518060c001604052805f6001600160a01b031681526020015f6001600160a01b031681526020015f6001600160a01b031681526020015f6001600160a01b031681526020015f8152602001606081525090565b81525f60208083018290526040805160c081018252838152918201839052818101839052606082018390526080820183905260a082019290925291019081525f6020820181905260409091015290565b6001600160a01b03811681146112e9575f5ffd5b8035611bc981611fe4565b803560ff81168114611bc9575f5ffd5b80151581146112e9575f5ffd5b6001600160401b03811681146112e9575f5ffd5b8035611bc981612020565b5f5f5f5f60808587031215612052575f5ffd5b843561205d81611fe4565b935061206b60208601612003565b9250604085013561207b81612013565b9150606085013561208b81612020565b939692955090935050565b5f5f604083850312156120a7575f5ffd5b82356120b281611fe4565b91506120c060208401612003565b90509250929050565b5f602082840312156120d9575f5ffd5b813561137281612020565b5f61024082840312156120f5575f5ffd5b50919050565b5f5f83601f84011261210b575f5ffd5b5081356001600160401b03811115612121575f5ffd5b602083019150836020828501011115612138575f5ffd5b9250929050565b5f5f5f5f6102808587031215612153575f5ffd5b61215d86866120e4565b93506102408501356001600160401b03811115612178575f5ffd5b612184878288016120fb565b90945092505061026085013561208b81612020565b5f602082840312156121a9575f5ffd5b5035919050565b5f5f5f5f5f5f5f5f6102e0898b0312156121c8575f5ffd5b6121d28a8a6120e4565b97506102408901356001600160401b038111156121ed575f5ffd5b6121f98b828c016120fb565b9098509650506102608901356001600160401b03811115612218575f5ffd5b6122248b828c016120fb565b909650945061223890506102808a01612003565b92506102a089013591506102c089013561225181612020565b809150509295985092959890939650565b5f5f60408385031215612273575f5ffd5b61227c83612003565b9150602083013561228c81612020565b809150509250929050565b5f5f5f5f5f5f60a087890312156122ac575f5ffd5b6122b587612003565b95506020870135945060408701356001600160401b038111156122d6575f5ffd5b6122e289828a016120fb565b90955093505060608701356122f681612020565b9150608087013561230681612020565b809150509295509295509295565b5f5f5f5f5f6102a08688031215612329575f5ffd5b61233387876120e4565b94506102408601356001600160401b0381111561234e575f5ffd5b61235a888289016120fb565b909550935050610260860135915061028086013561237781612020565b809150509295509295909350565b634e487b7160e01b5f52604160045260245ffd5b6040516101e081016001600160401b03811182821017156123bc576123bc612385565b60405290565b60405160c081016001600160401b03811182821017156123bc576123bc612385565b60405161010081016001600160401b03811182821017156123bc576123bc612385565b604051601f8201601f191681016001600160401b038111828210171561242f5761242f612385565b604052919050565b5f60808284031215612447575f5ffd5b604051608081016001600160401b038111828210171561246957612469612385565b60405282358152905080602083013561248181611fe4565b602082015260408381013590820152606092830135920191909152919050565b803561ffff81168114611bc9575f5ffd5b803563ffffffff81168114611bc9575f5ffd5b5f61024082840312156124d6575f5ffd5b6124de612399565b8235815290506124f060208301611ff8565b60208201526125028360408401612437565b604082015260c0820135606082015260e0820135608082015261252861010083016124a1565b60a082015261253a6101208301612003565b60c082015261254c6101408301611ff8565b60e08201526101608201356101008201526101808201356101208201526125766101a08301612034565b6101408201526125896101c08301612034565b61016082015261259c6101e08301612003565b6101808201526125af61020083016124b2565b6101a082015261022091909101356101c0820152919050565b5f6001600160401b038211156125e0576125e0612385565b50601f01601f191660200190565b5f5f6102608385031215612600575f5ffd5b61260a84846124c5565b91506102408301356001600160401b03811115612625575f5ffd5b8301601f81018513612635575f5ffd5b8035612648612643826125c8565b612407565b81815286602083850101111561265c575f5ffd5b816020840160208301375f602083830101528093505050509250929050565b5f5f5f5f5f60a0868803121561268f575f5ffd5b853561269a81611fe4565b945060208601356126aa81612013565b935060408601356126ba81612020565b925060608601359150608086013561237781612020565b634e487b7160e01b5f52601160045260245ffd5b8181038181111561051e5761051e6126d1565b5f8261271257634e487b7160e01b5f52601260045260245ffd5b500490565b8051611bc981611fe4565b8051611bc981612020565b5f82601f83011261273c575f5ffd5b815161274a612643826125c8565b81815284602083860101111561275e575f5ffd5b8160208501602083015e5f918101602001919091529392505050565b5f60c0828403121561278a575f5ffd5b6127926123c2565b9050815161279f81611fe4565b815260208201516127af81611fe4565b602082015260408201516127c281611fe4565b60408201526127d360608301612717565b60608201526080828101519082015260a08201516001600160401b038111156127fa575f5ffd5b6128068482850161272d565b60a08301525092915050565b5f60c08284031215612822575f5ffd5b61282a6123c2565b9050815161283781612020565b8152602082015161284781612020565b602082015260408281015190820152606082015161286481612020565b6060820152608082015161287781612020565b608082015260a09182015191810191909152919050565b8051611bc981612013565b5f602082840312156128a9575f5ffd5b81516001600160401b038111156128be575f5ffd5b82016101a081850312156128d0575f5ffd5b6128d86123e4565b6128e182612717565b8152602082810151908201526128f960408301612722565b604082015260608201516001600160401b03811115612916575f5ffd5b6129228682850161277a565b60608301525061293460808301612722565b60808201526129468560a08401612812565b60a08201526129586101608301612722565b60c082015261296a610180830161288e565b60e0820152949350505050565b5f60208284031215612987575f5ffd5b61137282612003565b5f602082840312156129a0575f5ffd5b813561137281611fe4565b5f602082840312156129bb575f5ffd5b611372826124b2565b5f602082840312156129d4575f5ffd5b611372826124a1565b5f61024082840312156129ee575f5ffd5b61137283836124c5565b818382375f9101908152919050565b5f63ffffffff821663ffffffff8103612a2257612a226126d1565b60010192915050565b634e487b7160e01b5f52603260045260245ffd5b5f81612a4d57612a4d6126d1565b505f190190565b60808152846080820152848660a08301375f60a08683018101919091526001600160401b03948516602083015260ff93909316604082015292166060830152601f909201601f19160101919050565b805182526020810151612ac160208401826001600160a01b03169052565b506040810151612afb6040840182805182526020808201516001600160a01b03169083015260408082015190830152606090810151910152565b50606081015160c0830152608081015160e083015260a081015161ffff81166101008401525060c081015160ff81166101208401525060e08101516001600160a01b038116610140840152506101008101516101608301526101208101516101808301526101408101516001600160401b0381166101a0840152506101608101516001600160401b0381166101c08401525061018081015160ff81166101e0840152506101a081015163ffffffff8116610200840152506101c001516102209190910152565b5f81518084528060208401602086015e5f602082860101526020601f19601f83011685010191505092915050565b838152612bff6020820184612aa3565b6102806102608201525f612c17610280830184612bc1565b95945050505050565b808202811582820484141761051e5761051e6126d1565b8082018082111561051e5761051e6126d1565b5f5f85851115612c58575f5ffd5b83861115612c64575f5ffd5b5050820193919092039150565b80356001600160f01b03198116906002841015612ca2576001600160f01b0319600285900360031b81901b82161691505b5092915050565b612cb38187612aa3565b6102c06102408201525f612ccb6102c0830187612bc1565b610260830195909552506001600160a01b03929092166102808301526001600160401b03166102a0909101529291505056fea2646970667358221220d1853fc204b1c95a98119330493674109d6474f66f59b2f4739a7fda12ed268064736f6c634300081e0033" as const;
